// The unread share of a partial answer is owed back (src/unread-share.js), by
// the large crawl's rule (one `<tx>#unread` row a settlement beside any
// whole-charge debt, src/refund-ledger.js; proved against the settlement it
// names, scripts/refund-run.js). Offline: the real refund ledger (file mode)
// in a temp directory, real x402 payment headers, a stubbed response.
//
// Proves, each beside a control:
//  - a full answer owes nothing and arms no booking;
//  - a half-read answer on an x402 exact payment books half of what was paid
//    (the signed amount on its chain), on a settled final 200 only, keyed
//    `<tx>#unread`, once a settlement;
//  - the answer states the share in fields: unreadShare, payment, owedUsd,
//    refund and refundStatusUrl;
//  - a whole-charge debt of the same settlement lands less the unread row (the
//    two never exceed the charge); a slug off the list lands as before;
//  - a credits call is debited the read share; a step of another answer and a
//    call with no payment owe nothing;
//  - the refund job proves an unread row against the settlement it names.
//   node scripts/test-unread-share.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "a402-unread-share-"));
process.env.REFUND_DB_DIR = tmp;
process.env.BASE_URL = "https://agent402.example";

const { unreadShare, listPriceUsdOf, unreadPaymentKindOf, unreadShareRule, NOT_REPAYABLE, UNREAD_MIN_OWED_USD, __test } = await import("../src/unread-share.js");
const ledger = await import("../src/refund-ledger.js");
const { UNREAD_SHARE_CLASSES, isUnreadShareSlug, crawlUnreadBaseOf, CRAWL_UNREAD_SUFFIX } = await import("../src/tools/crawl-large-price.js");
const { proofTxOf } = await import("./refund-run.js");
const { runAsStep } = await import("../src/not-charged.js");

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exitCode = 1; } };

const PAYER = "0x1111111111111111111111111111111111111111";
let txSeq = 0;
const nextTx = () => `0x${(++txSeq).toString(16).padStart(64, "c")}`;
// An x402 v2 exact payment on Base that signed `atomic` USDC base units.
const paymentHeader = (atomic) => Buffer.from(JSON.stringify({
  x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" },
  payload: { signature: "0x" + "ab".repeat(65), authorization: { from: PAYER, to: "0x2222222222222222222222222222222222222222", value: String(atomic), validAfter: "0", validBefore: "9999999999", nonce: "0x" + "01".repeat(32) } },
})).toString("base64");
const paidReq = (atomic) => { const h = { "payment-signature": paymentHeader(atomic) }; return { headers: h, header: (n) => h[String(n).toLowerCase()] }; };
const settledRes = (tx, status = 200) => {
  const receipt = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "eip155:8453", payer: PAYER })).toString("base64");
  return { statusCode: status, getHeader: (n) => (String(n).toLowerCase() === "payment-response" ? receipt : undefined) };
};
const runHooks = (req, okSettled, res) => { for (const fn of req.__onSettled || []) fn(okSettled, res); };
const rowFor = async (ev) => { await ledger.refundLedgerFlush(); return ledger.refundByEvidence(ev); };
const flushHooks = () => new Promise((r) => setTimeout(r, 20));

// 0. The named list and the price reader.
ok(Object.keys(UNREAD_SHARE_CLASSES).join(",") === "site-crawl-large,funding-screener,onchain-sql,onchain-sql-v2", "the named list: the large crawl, the funding screener, onchain-sql and onchain-sql-v2");
ok(isUnreadShareSlug("onchain-sql") && !isUnreadShareSlug("onchain-sql-schema") && !isUnreadShareSlug("constructor") && !isUnreadShareSlug(undefined), "only a listed slug is on it (never an inherited key)");
ok(listPriceUsdOf("$0.005") === 0.005 && listPriceUsdOf("$0.030") === 0.03 && listPriceUsdOf("free") === 0, "a catalog price string reads as USD");

// 1. A full answer owes nothing and arms nothing.
{
  const req = paidReq(30000);
  const { fields } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 7, of: 7, unit: "days" });
  ok(fields.owedUsd === 0 && !("refund" in fields) && fields.unreadShare.read === 7 && fields.unreadShare.of === 7 && fields.unreadShare.unreadFraction === 0 && fields.payment === "exact", `a full answer owes nothing (${JSON.stringify(fields)})`);
  ok(!req.__onSettled, "and arms no booking");
}

// 2. Half read on an exact payment: half of what was paid, booked on a settled 200.
{
  const req = paidReq(30000); // $0.03 signed
  const { fields, apply } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 3, of: 6, unit: "days", note: "walk stopped by time" });
  const answer = apply({ rows: [], ...fields });
  ok(answer.owedUsd === 0.015 && answer.refund === "owed" && answer.refundStatusUrl === "https://agent402.example/api/refunds?tx={transaction}" && answer.payment === "exact", `the answer states half owed and where to read it (${JSON.stringify(fields)})`);
  ok(answer.unreadShare.read === 3 && answer.unreadShare.of === 6 && answer.unreadShare.unit === "days" && answer.unreadShare.unreadFraction === 0.5, "the share read is in fields");
  ok(Array.isArray(req.__onSettled) && req.__onSettled.length === 1, "one booking is armed");
  const tx = nextTx();
  runHooks(req, false, settledRes(tx));
  await flushHooks();
  ok(!(await rowFor(`${tx}${CRAWL_UNREAD_SUFFIX}`)), "control: a payment that did not settle books nothing");
  runHooks(req, true, settledRes(tx, 500));
  await flushHooks();
  ok(!(await rowFor(`${tx}${CRAWL_UNREAD_SUFFIX}`)), "control: a final answer that is not a 200 books nothing");
  runHooks(req, true, settledRes(tx));
  await flushHooks();
  const row = await rowFor(`${tx}${CRAWL_UNREAD_SUFFIX}`);
  ok(row?.status === "owed" && Math.abs(row.priceUsd - 0.015) < 1e-9 && row.slug === "onchain-sql" && row.payer === PAYER && /^onchain-sql-unread: 3 of 6 days read/.test(row.note || ""), `half is booked owed, keyed <tx>#unread (${JSON.stringify(row && { status: row.status, priceUsd: row.priceUsd, note: row.note })})`);
  runHooks(req, true, settledRes(tx));
  await flushHooks();
  await ledger.refundLedgerFlush();
  ok(ledger.listRefunds({ status: "all" }).filter((r) => r.evidence.startsWith(tx)).length === 1, "a second final books nothing more (one row a settlement)");
  ok(crawlUnreadBaseOf(row) === tx && proofTxOf(row) === tx, "the refund job proves the row against the settlement it names");
  // A whole-charge debt of the same settlement (the answer was lost after it
  // settled) lands less the unread row: the two never exceed the charge.
  ledger.recordRefundOwed({ slug: "onchain-sql", network: "eip155:8453", payer: PAYER, priceUsd: 0.03, tx, httpStatus: 499, note: "hang-up" });
  const base = await rowFor(tx);
  ok(base?.status === "owed" && Math.abs(base.priceUsd - 0.015) < 1e-9, `the whole-charge debt lands less the unread share (${base?.priceUsd})`);
}

// 3. The amount owed reads the charge on its chain, not the list price.
{
  const req = paidReq(36000); // a chain premium: $0.036 signed for a $0.03 list price
  const { fields } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 4, unit: "days" });
  ok(fields.owedUsd === 0.027, `three quarters of the signed amount is owed (${fields.owedUsd})`);
}

// 4. The funding screener: pages of the cap.
{
  const req = paidReq(5000);
  const { fields } = await unreadShare(req, { slug: "funding-screener", listPriceUsd: 0.005, read: 12, of: 24, unit: "pages" });
  ok(fields.owedUsd === 0.0025 && fields.unreadShare.unit === "pages", `half the pages unread owes half (${fields.owedUsd})`);
  const tx = nextTx();
  runHooks(req, true, settledRes(tx));
  await flushHooks();
  const row = await rowFor(`${tx}${CRAWL_UNREAD_SUFFIX}`);
  ok(row?.status === "owed" && row.slug === "funding-screener" && /^funding-screener-unread: 12 of 24 pages read/.test(row.note || ""), "booked under its own class");
}

// 5. Control: a slug off the list books as before (no unread key, a whole-charge debt stands whole).
{
  const tx = nextTx();
  ledger.recordRefundOwed({ slug: "whois", network: "eip155:8453", payer: PAYER, priceUsd: 0.01, tx, httpStatus: 200, crawlPart: "unread", note: "x" });
  await ledger.refundLedgerFlush();
  ok(!(await rowFor(`${tx}${CRAWL_UNREAD_SUFFIX}`)) && (await rowFor(tx))?.priceUsd === 0.01, "an unlisted slug never gets a <tx>#unread key");
  const req = paidReq(10000);
  const { fields } = await unreadShare(req, { slug: "whois", listPriceUsd: 0.01, read: 1, of: 2, unit: "x" });
  ok(fields.owedUsd === 0 && !req.__onSettled, "and the helper owes nothing for it");
}

// 6. Credits: debited the read share. A step and an unpaid call: nothing.
{
  const h = {};
  const req = { headers: h, header: () => undefined, creditsSettled: true, creditsPriceUsd: 0.03 };
  ok((await unreadPaymentKindOf(req)) === "credits", "setup: a credits call");
  const { fields, apply } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 2, of: 3, unit: "days" });
  const answer = apply({ ...fields });
  ok(fields.chargedUsd === 0.02 && fields.owedUsd === 0 && answer.__actualChargeUsd === 0.02 && !req.__onSettled, `a credits call is debited the days read (${fields.chargedUsd})`);
  const unpaid = { headers: {}, header: () => undefined };
  const r0 = await unreadShare(unpaid, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 3, unit: "days" });
  ok(r0.fields.payment === "none" && r0.fields.owedUsd === 0 && !unpaid.__onSettled, "a call with no payment owes nothing");
  const parent = paidReq(30000);
  const stepped = await runAsStep(() => unreadShare(parent, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 3, unit: "days" }));
  ok(stepped.fields.owedUsd === 0 && !parent.__onSettled, "a step handed its parent's paid request owes nothing (the parent's payment is not this tool's)");
  ok(UNREAD_MIN_OWED_USD === 0.000001, "the smallest amount owed is one base unit");
}

// 7. Every rail the refund run repays (scripts/refund-run.js familyOf: evm,
//    tempo, solana, stellar, algorand) books the unread share; a rail it cannot
//    repay a share on keeps the full charge and says so.
{
  const { familyOf, normalizeNetwork } = await import("./refund-run.js");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const x402On = (network, payer) => {
    const h = { "payment-signature": b64({ x402Version: 2, accepted: { scheme: "exact", network }, payload: { transaction: "signed" } }) };
    return { req: { headers: h, header: (n) => h[String(n).toLowerCase()] }, res: (tx) => ({ statusCode: 200, getHeader: (n) => (String(n).toLowerCase() === "payment-response" ? b64({ success: true, transaction: tx, network, payer }) : undefined) }) };
  };
  const RAILS = [
    ["evm (Arbitrum)", "eip155:42161", "0x3333333333333333333333333333333333333333", () => nextTx()],
    ["solana", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "So1anaPayer11111111111111111111111111111", () => `5${"x".repeat(60)}${++txSeq}`],
    ["stellar", "stellar:pubnet", "G" + "A".repeat(55), () => `${(++txSeq).toString(16).padStart(64, "d")}`],
    ["algorand", "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "B".repeat(58), () => `ALGOTX${++txSeq}`],
  ];
  for (const [label, network, payer, mkTx] of RAILS) {
    ok(familyOf(normalizeNetwork(network)) !== "unknown", `setup: the refund run repays on ${label} (${familyOf(normalizeNetwork(network))})`);
    const { req, res } = x402On(network, payer);
    const prevCharge = __test.setChargeOf(async (list) => list);
    const { fields } = await unreadShare(req, { slug: "funding-screener", listPriceUsd: 0.005, read: 12, of: 24, unit: "pages" });
    __test.setChargeOf(prevCharge);
    ok(fields.payment === "exact" && fields.owedUsd === 0.0025 && fields.refund === "owed", `${label}: half owed in fields`);
    const tx = mkTx();
    runHooks(req, true, res(tx));
    await flushHooks();
    const row = (await (async () => { await ledger.refundLedgerFlush(); return ledger.listRefunds({ status: "all" }); })()).find((r) => r.slug === "funding-screener" && r.evidence.endsWith("#unread") && r.evidence.toLowerCase().startsWith(String(tx).toLowerCase()));
    ok(row?.status === "owed" && Math.abs(row.priceUsd - 0.0025) < 1e-9 && row.payer === payer && row.network === network && proofTxOf(row).toLowerCase() === String(tx).toLowerCase(), `${label}: booked owed to the payer, keyed <tx>#unread, proved against the settlement (${JSON.stringify(row)} proof ${row && proofTxOf(row)})`);
  }
  // Tempo: a push charge, the payer read after the answer (booked once it is known).
  {
    const TX = nextTx();
    let done;
    const read = new Promise((r) => { done = r; });
    const req = { headers: {}, header: () => undefined, tempoSettled: true, mppTempoPushHash: TX, mppTempoLedgerPayerRead: read };
    const { fields } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 3, unit: "days" });
    ok(fields.payment === "tempo" && fields.owedUsd === 0.02 && fields.refund === "owed", `tempo: two thirds owed in fields (${JSON.stringify(fields)})`);
    runHooks(req, true, { statusCode: 200, getHeader: () => undefined });
    await flushHooks();
    ok(!(await rowFor(`${TX}${CRAWL_UNREAD_SUFFIX}`)), "tempo: nothing booked while the sender read is pending");
    req.mppTempoLedgerPayer = PAYER; req.mppTempoLedgerPayerReadDone = true; done(PAYER);
    await flushHooks();
    const row = await rowFor(`${TX}${CRAWL_UNREAD_SUFFIX}`);
    ok(row?.status === "owed" && Math.abs(row.priceUsd - 0.02) < 1e-9 && row.payer === PAYER && row.network === "tempo" && row.wire === "mpp-tempo" && familyOf(normalizeNetwork(row.network)) === "tempo", `tempo: booked owed to the chain-read sender once known (${row?.evidence})`);
    // A pull charge: the transaction is the receipt's reference.
    const { receiptHeader } = await import("../src/mpp-receipt.js");
    const PULL = nextTx();
    const pull = { headers: {}, header: () => undefined, tempoSettled: true, mppTempoLedgerPayer: PAYER };
    await unreadShare(pull, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 2, unit: "days" });
    const rh = receiptHeader({ method: "tempo", status: "success", reference: PULL, timestamp: new Date().toISOString() });
    runHooks(pull, true, { statusCode: 200, getHeader: (n) => (String(n).toLowerCase() === "payment-receipt" ? rh : undefined) });
    await flushHooks();
    ok((await rowFor(`${PULL}${CRAWL_UNREAD_SUFFIX}`))?.priceUsd === 0.015, "tempo pull: keyed on the receipt's reference");
  }
  // Controls: rails the refund run cannot repay a share on keep the full charge.
  {
    const { lightningPaymentOf } = await import("../src/mpp-settled-method.js");
    const card = { headers: {}, header: () => undefined, stripeSettled: true };
    const ln = { headers: {}, header: () => undefined, lightningSettled: true, lightningPayment: { paymentHash: "ab".repeat(32), sats: 30, usdQuote: 0.03 } };
    const chHdr = { "payment-signature": b64({ x402Version: 2, accepted: { scheme: "batch-settlement", network: "eip155:8453" }, payload: {} }) };
    const channel = { headers: chHdr, header: (n) => chHdr[String(n).toLowerCase()] };
    ok(lightningPaymentOf(ln)?.paymentHash, "setup: a Lightning payment");
    for (const [label, req, word] of [["a card", card, "card"], ["Lightning", ln, "lightning"], ["an x402 channel call", channel, "x402-channel"]]) {
      const { fields } = await unreadShare(req, { slug: "onchain-sql", listPriceUsd: 0.03, read: 1, of: 2, unit: "days" });
      ok(fields.payment === word && fields.owedUsd === 0 && fields.refund === NOT_REPAYABLE && !("refundStatusUrl" in fields) && !req.__onSettled, `control: ${label} keeps the full charge and says so (${JSON.stringify(fields)})`);
    }
    ok(NOT_REPAYABLE === "not-repayable-on-this-rail" && /keeps the full charge/.test(unreadShareRule("days")) && /Tempo charge/.test(unreadShareRule("days")), "the rule in words names both sides");
  }
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed${process.exitCode ? ", FAILURES above" : ""}`);
process.exit(process.exitCode || 0);

#!/usr/bin/env node
// Offline: the AWS Marketplace sales record the operator reads on
// GET /__operator/aws.json (`sales`, src/sales-ledger.js awsSalesPage). A
// seeded ledger holds sales on every rail; the record lists only the rows on
// the private rail "aws", newest first, a page at a time, with counts and
// dollars for all time and the last 30 days. The route reads it only after its
// operator check, and the public /api/revenue answer is byte-identical before
// and after the record is read (it keeps folding aws into "marketplace").
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { serverSource } from "./lib/server-source.js";

const dir = mkdtempSync(join(tmpdir(), "a402-awssales-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
process.env.REVENUE_LEDGER_DB = join(dir, "ledger.db");
process.env.STATS_DB_DIR = dir;
process.env.REVENUE_DAILY_START = "2026-01-01";

const ledger = await import("../src/sales-ledger.js");
const { recordSale, salesSummary, awsSalesPage, AWS_SALES_PAGE_DEFAULT, AWS_SALES_PAGE_MAX } = ledger;
const { revenueApiHandlers } = await import("../src/revenue-live.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;
const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const tx = (n) => "0x" + String(n).repeat(64).slice(0, 64);

// Every other rail first, interleaved with the AWS sales, so order and the
// rail filter are both read.
const OTHER_TX = [tx(1), tx(2), "pi_card1", "pi_pack1", tx(9)];
recordSale({ slug: "hash", priceUsd: 0.01, rail: "usdc", network: "base", payer: A, tx: tx(1), wire: "x402" });
recordSale({ slug: "echo", priceUsd: 0.003, quoteUsd: 0.003, rail: "aws", network: "aws:base", payer: null, tx: "awspay-first", wire: "aws" });
recordSale({ slug: "hash", priceUsd: 0.003, rail: "usdc", network: "tempo", payer: B, tx: tx(2), wire: "mpp-tempo" });
recordSale({ slug: "recall-report", priceUsd: 1, rail: "card", network: "stripe", payer: null, tx: "pi_card1", wire: "stripe-checkout" });
recordSale({ slug: "redact", priceUsd: 0.005, quoteUsd: 0.005, rail: "aws", network: "aws:base", payer: null, tx: "awspay-own", wire: "aws", synthetic: true });
recordSale({ slug: "credits:starter", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: "key_1", tx: "pi_pack1", wire: "stripe-checkout" });
recordSale({ slug: "hash", priceUsd: 0.25, rail: "credits", network: "stripe", payer: "key_1", tx: null, wire: "credits" });
recordSale({ slug: "whois", priceUsd: 0.0075, quoteUsd: 0.01, rail: "referral", wire: "referral", network: "base", payer: B, tx: tx(9) });
recordSale({ slug: "hash", priceUsd: 0.001, rail: "pow", network: null, payer: null, tx: null });
recordSale({ slug: "sql-guard", priceUsd: 0.02, quoteUsd: 0.02, rail: "aws", network: "aws:base", payer: null, tx: "awspay-last", wire: "aws" });

// --- the public answer, before the record is read ---
const app = express();
const snap = { spec: "agent402-revenue/1", asOf: "2026-12-01T00:00:00.000Z", rails: [] };
const api = revenueApiHandlers({ snapshot: async () => snap, ledger: async () => ({ sales: salesSummary({ days: 30 }) }), authed: () => false });
app.get("/api/revenue", api.publicHandler);
const srv = app.listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const base = `http://127.0.0.1:${srv.address().port}`;
// The one field that moves with the clock (a stale snapshot's next refresh is
// read from now) is set aside; every other byte is compared.
const publicRead = async () => (await (await fetch(`${base}/api/revenue`)).text()).replace(/"nextRefreshAt":"[^"]*"/, '"nextRefreshAt":"-"');
// The first answer can come before the boot's own reads land: the baseline is
// the first one that two reads a moment apart agree on.
let publicBefore = await publicRead();
await waitUntil(async () => {
  const again = await publicRead(), same = again === publicBefore;
  publicBefore = again;
  return same;
}, { stepMs: 250 });
const summaryBefore = JSON.stringify(salesSummary({ days: 30 }));

// --- the record ---
const page = await awsSalesPage();
ok(AWS_SALES_PAGE_DEFAULT === 100 && page.limit === 100 && page.nextCursor === null, "the default page holds 100 rows and says there is no next page");
ok(JSON.stringify(page.rows.map((r) => r.paymentId)) === JSON.stringify(["awspay-last", "awspay-own", "awspay-first"]), `the AWS rows, newest first (${page.rows.map((r) => r.paymentId).join(",")})`);
ok(page.rows.every((r) => Object.keys(r).join() === "at,slug,priceUsd,paymentId,internal" && !Number.isNaN(Date.parse(r.at)) && r.at === new Date(Date.parse(r.at)).toISOString()), "each row is { at (ISO), slug, priceUsd, paymentId, internal }");
ok(page.rows[0].slug === "sql-guard" && near(page.rows[0].priceUsd, 0.02) && page.rows[0].internal === false && page.rows[1].internal === true && page.rows[2].internal === false, "slug, price and the internal flag are the booked row's");
const text = JSON.stringify(page);
ok(OTHER_TX.every((t) => !text.includes(t)) && !/recall-report|credits:starter|whois|"hash"/.test(text), "no other rail's row appears in the record");
ok(page.allTime.sales === 3 && near(page.allTime.usd, 0.028) && page.allTime.outside.sales === 2 && near(page.allTime.outside.usd, 0.023), `all time: three sales, $0.028; two outside, $0.023 (${JSON.stringify(page.allTime)})`);
ok(page.recent.days === 30 && page.recent.sales === 3 && near(page.recent.usd, 0.028) && page.recent.outside.sales === 2, `the last 30 days hold the same sales today (${JSON.stringify(page.recent)})`);
const later = await awsSalesPage({ now: Date.now() + 40 * 86_400_000 });
ok(later.recent.sales === 0 && later.recent.usd === 0 && later.recent.outside.sales === 0 && later.allTime.sales === 3 && later.rows.length === 3, "forty days on, the recent window is empty and all time is unchanged");

// --- pages ---
const p1 = await awsSalesPage({ limit: 2 });
ok(p1.rows.length === 2 && typeof p1.nextCursor === "string" && p1.allTime.sales === 3, "a page of two says there is a next page and keeps the totals");
const p2 = await awsSalesPage({ limit: "2", cursor: p1.nextCursor });
ok(p2.rows.length === 1 && p2.nextCursor === null, "the next page holds the last row and ends the record");
ok(JSON.stringify([...p1.rows, ...p2.rows]) === JSON.stringify(page.rows), "the pages together are the whole record, in order, with no row twice");
for (const [bad, label] of [[{ limit: 0 }, "limit 0"], [{ limit: AWS_SALES_PAGE_MAX + 1 }, "limit over the cap"], [{ limit: "ten" }, "a word for a limit"], [{ limit: 1.5 }, "a fractional limit"], [{ cursor: "not-a-cursor" }, "an unusable cursor"], [{ cursor: Buffer.from("1:2:3").toString("base64url") }, "a cursor of the wrong shape"]]) {
  let code = null;
  try { await awsSalesPage(bad); } catch (e) { code = e.statusCode; }
  ok(code === 400, `${label} is refused with a 400`);
}

// --- the public answer is unchanged, and folds aws into marketplace ---
const publicAfter = await publicRead();
ok(publicAfter === publicBefore && JSON.stringify(salesSummary({ days: 30 })) === summaryBefore, "the public /api/revenue answer and the sales summary are byte-identical after the record is read");
const byRail = JSON.parse(publicAfter).sales?.totals?.byRail || {};
ok(byRail["external:marketplace"] === 3 && !Object.keys(byRail).some((k) => /aws/.test(k)), `control: the public rail split counts the two outside AWS sales and the referral sale under marketplace, never aws (${JSON.stringify(byRail)})`);
ok(!/awspay-/.test(publicAfter), "the public answer carries no AWS payment id");
srv.close();

// --- the route reads it only after its operator check, never cached ---
{
  const src = serverSource();
  const route = src.indexOf('app.get("/__operator/aws.json"');
  const end = src.indexOf("\n});", route);
  const body = src.slice(route, end);
  const auth = body.indexOf("if (!operatorAuthed(req)) return operatorNotFound(req, res);");
  const read = body.indexOf("awsSalesPage(");
  ok(route > 0 && auth > 0 && read > auth && /private, no-store/.test(body.slice(0, read)), "/__operator/aws.json reads the record after its operator check, with private, no-store set first");
  ok((body.match(/\bsales\b(?=\s*[},])/g) || []).length === 2, "both answers (gate built or not) carry `sales`");
  ok([...src.matchAll(/awsSalesPage\(/g)].length === 1, "no other server route reads the record");
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

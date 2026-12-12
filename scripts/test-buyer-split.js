// The operator's buyer split (src/buyer-split.js, /__operator/buyer-split.json):
// own wallets, single-call and repeat outside payers, and the 7-day return per
// tool, over the x402 settled sales of a window.
//
//   - a sale the ledger marked internal, or whose payer is on our wallet list,
//     is ours, never outside; a sale with no payer is outside and apart;
//   - single and repeat buyers and their sales; the repeat median and mean;
//   - the 7-day return counts only buyers whose first sale was at least 7
//     days before the window's end, and a second sale within 7 days of it;
//   - the per-tool list is capped and says so in fields;
//   - no address leaves the report;
//   - the SQL reads the slug beside the payer-origin columns, both
//     placeholder styles, and the ledger reader answers rows from a seeded
//     ledger.
//
//   node scripts/test-buyer-split.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oursMs } from "./lib/ours-clock.js";

process.env.SALES_LEDGER_DB = join(mkdtempSync(join(tmpdir(), "buyer-split-")), "sales.db");
const { buyerSplitReport, buyerSplitReportAsync, RETURN_WINDOW_MS } = await import("../src/buyer-split.js");
const { x402SalesSql, windowOf } = await import("../src/payer-origin.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const DAY = 86_400_000;
const w = windowOf({ days: 30, now: Date.UTC(2026, 11, 10) });
const at = (d) => w.fromMs + d * DAY; // d days after the window start
const A = "0xaaaa000000000000000000000000000000000001";
const B = "0xbbbb000000000000000000000000000000000002";
const C = "0xcccc000000000000000000000000000000000003";
const OURS = "0x0000000000000000000000000000000000000099";
const rows = [
  // ours: one marked in the ledger, one by the wallet list
  { ts: at(1), payer: "0xburner", internal: 1, slug: "search" },
  { ts: at(2), payer: OURS, internal: 0, slug: "search" },
  // A: search twice within 7 days (first at day 1: eligible, returned)
  { ts: at(1), payer: A, internal: 0, slug: "search" },
  { ts: at(3), payer: A, internal: 0, slug: "search" },
  // B: search twice, 10 days apart (eligible, not returned within 7), extract once
  { ts: at(2), payer: B, internal: 0, slug: "search" },
  { ts: at(12), payer: B, internal: 0, slug: "search" },
  { ts: at(5), payer: B, internal: 0, slug: "extract" },
  // C: one call 2 days before the end (single-call, not yet eligible)
  { ts: at(28), payer: C, internal: 0, slug: "search" },
  // no payer, and one outside the window
  { ts: at(4), payer: null, internal: 0, slug: "dns" },
  { ts: w.toMs + 1, payer: A, internal: 0, slug: "search" },
];
const r = buyerSplitReport(rows, new Set([OURS]), w);
ok(r.ours.sales === 2 && r.ours.buyers === 2, `ours: the marked sale and the listed wallet's (${r.ours.sales} sales, ${r.ours.buyers} buyers)`);
ok(r.outside.buyers === 3 && r.outside.sales === 7 && r.outside.salesWithoutPayer === 1, `outside: 3 buyers, 7 sales of which 1 names no payer (${r.outside.buyers}/${r.outside.sales}/${r.outside.salesWithoutPayer})`);
ok(r.outside.singleCall.buyers === 1 && r.outside.repeat.buyers === 2 && r.outside.repeat.sales === 5, `single 1 (C), repeat 2 (A 2, B 3) (${JSON.stringify(r.outside.repeat)})`);
ok(r.outside.repeat.salesPerBuyerMedian === 2.5 && r.outside.repeat.salesPerBuyerMean === 2.5, "repeat median and mean");
const search = r.perTool.find((t) => t.slug === "search");
ok(search && search.outsideBuyers === 3 && search.outsideSales === 5, `search: 3 outside buyers, 5 sales (${JSON.stringify(search)})`);
ok(search.returnEligibleBuyers === 2 && search.returnedWithin7Days === 1 && search.returnRate7d === 0.5, "search 7-day return: A returned, B came back after 10 days, C is too recent to judge");
const extract = r.perTool.find((t) => t.slug === "extract");
ok(extract.returnEligibleBuyers === 1 && extract.returnedWithin7Days === 0 && extract.returnRate7d === 0, "extract: one eligible buyer, no return");
ok(r.perTool.find((t) => t.slug === "dns")?.returnRate7d === null, "a tool with no eligible buyer reads null, not 0");
ok(r.perTool[0].slug === "search", "per tool sorted by outside buyers");
ok(r.perToolList.complete === true && r.perToolList.returned === r.perTool.length, "an uncapped list says complete");
const capped = buyerSplitReport(rows, new Set([OURS]), w, { perToolMax: 1 });
ok(capped.perTool.length === 1 && capped.perToolList.truncated === true && capped.perToolList.matched === 3, "a capped list says truncated, with the full count");
const text = JSON.stringify(r);
ok(![A, B, C, OURS, "0xburner"].some((a) => text.includes(a)), "no address leaves the report");
ok(r.window.days === 30 && Number.isFinite(RETURN_WINDOW_MS), "the window is stated");
// CONTROL: with an empty wallet list the listed wallet's sale is outside.
const noList = buyerSplitReport(rows, new Set(), w);
ok(noList.ours.sales === 1 && noList.outside.buyers === 4, "CONTROL: without the wallet list only the marked sale is ours");

// SQL and the ledger reader.
ok(/s\.slug/.test(x402SalesSql("sales", () => "?", { slug: true })) && !/s\.slug/.test(x402SalesSql("sales")), "the slug column is added only when asked");
ok(/\$1/.test(x402SalesSql("s", (i) => `$${i}`, { slug: true })), "either placeholder style");
const ledger = await import("../src/sales-ledger.js");
await ledger.salesLedgerReady();
ledger.recordSale({ slug: "search", priceUsd: 0.009, rail: "usdc", network: "eip155:8453", payer: A, tx: `0x${"ab".repeat(32)}`, wire: "x402" });
await ledger.salesLedgerFlush();
const got = ledger.x402SalesSlugWindow(Date.now() - DAY, Date.now() + DAY);
ok(got.length === 1 && got[0].slug === "search" && got[0].payer === A && Number(got[0].internal) === 0, `the ledger reader answers the seeded sale with its slug (${JSON.stringify(got)})`);

// The operator route reads the window a page of row ids per turn and reports
// in slices: no turn holds the loop for the whole window.
{
  const { createRequire } = await import("node:module");
  const Database = createRequire(import.meta.url)("better-sqlite3");
  const raw = new Database(process.env.SALES_LEDGER_DB);
  const cols = new Set(raw.prepare("PRAGMA table_info(sales)").all().map((c) => c.name));
  const N = 9000, now = Date.now();
  const ins = raw.prepare(`INSERT INTO sales (ts, slug, rail, network, payer, tx, wire, internal${cols.has("price_usd") ? ", price_usd" : ""}) VALUES (?, ?, 'usdc', 'eip155:8453', ?, ?, 'x402', 0${cols.has("price_usd") ? ", 0.01" : ""})`);
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${x402SalesSql("sales", () => "?", { slug: true, idRange: true })}`).all(0, 1, 0, 1).map((r) => r.detail);
  const outer = plan.filter((d) => / s\b/.test(d) && !/ f\b/.test(d));
  ok(outer.length > 0 && outer.every((d) => /PRIMARY KEY|^SCAN s$/.test(d) && !/idx_sales/.test(d)), `a page is read on the rowid range, never an index over the whole window (${outer.join("; ")})`);
  raw.transaction(() => { for (let i = 0; i < N; i++) ins.run(now - 3 * DAY + i * 10, `tool-${i % 40}`, `0x${(i % 700).toString(16).padStart(40, "0")}`, `0xpage${i}`); })();
  raw.close();
  const sync = ledger.x402SalesSlugWindow(now - 4 * DAY, now + DAY);
  let turns = 0, gap = 0, last = oursMs(), on = true;
  const tick = () => { const t = oursMs(); gap = Math.max(gap, t - last); last = t; turns++; if (on) setImmediate(tick); };
  setImmediate(tick);
  ledger._setSummaryPageCostForTests(() => { const end = performance.now() + 15; while (performance.now() < end); });
  const paged = await ledger.x402SalesSlugWindowAsync(now - 4 * DAY, now + DAY);
  ledger._setSummaryPageCostForTests(null);
  on = false;
  const key = (r) => `${r.ts}|${r.payer}|${r.slug}|${Number(r.internal)}`;
  ok(paged.length === sync.length && paged.length >= N && [...paged].map(key).sort().join() === [...sync].map(key).sort().join(), `the paged read answers the one-query read's rows (${paged.length} of ${sync.length})`);
  ok(turns >= 4 && gap < 50, `the paged read yields between pages of row ids (${turns} turns, longest ${gap.toFixed(0)} ms with a 15 ms page cost)`);
  const many = Array.from({ length: 200_000 }, (_, i) => ({ ts: w.fromMs + (i % 29) * DAY + i, payer: `0x${(i % 3000).toString(16).padStart(40, "0")}`, internal: i % 10 === 0 ? 1 : 0, slug: `tool-${i % 400}` }));
  turns = 0; gap = 0; last = oursMs(); on = true; setImmediate(tick);
  const t0 = performance.now();
  const asyncReport = await buyerSplitReportAsync(many, new Set(), w);
  const asyncMs = performance.now() - t0;
  on = false;
  ok(JSON.stringify(asyncReport) === JSON.stringify(buyerSplitReport(many, new Set(), w)), "the sliced report is the one-pass report");
  ok(turns >= 2 && gap < 50, `the sliced report over 200,000 sales yields between slices (${turns} turns, longest ${gap.toFixed(0)} ms, ${asyncMs.toFixed(0)} ms in all)`);
  const route = (await import("node:fs")).readFileSync(new URL("../src/server/operator-misc.js", import.meta.url), "utf8");
  const at = route.indexOf('"/__operator/buyer-split.json"');
  const body = route.slice(at, at + 1400);
  ok(at > 0 && /await x402SalesSlugWindowAsync\(/.test(body) && /await buyerSplitReportAsync\(/.test(body) && !/x402SalesSlugWindow\(/.test(body), "the operator route reads the paged rows and the sliced report");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

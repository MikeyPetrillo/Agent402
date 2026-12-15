// The operator's sales range (/__operator/sales-range.json,
// src/sales-ledger.js operatorSalesRangeAsync): itemized rows with their
// settle tx for [from, to), in ts order, paged by a cursor that never skips or
// repeats a row (rows sharing one ts included), at most 31 days per call; the
// payer filter reads an EVM address in any case and a base58 address only as
// written; per payer groups filtered by count and sum find "three sales
// totaling $0.067 for one payer"; every parameter is checked (an injection
// attempt is refused, a valid value beside it is answered); the walk is
// bounded and answers a cursor where it stopped; the read writes nothing; the
// route refuses without the operator token and is private with it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { bootServer } from "./lib/boot-server.js";
import { pushAll } from "./lib/spread-safe.js";

const dir = mkdtempSync(join(tmpdir(), "op-range-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
const ledger = await import("../src/sales-ledger.js");
const { recordSale, operatorSalesRangeAsync, operatorSalesRangeParams, operatorRangePlans, _setRangeBudgetForTests, salesLedgerFlush } = ledger;
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DAY = 86_400_000;
const T0 = Date.parse("2026-09-16T00:00:00Z");
const T1 = Date.parse("2026-09-24T18:18:00Z");
const EVM = "0xAbCdEf0123456789abcdef0123456789ABCDEF01"; // checksum-style mixed case
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const D = "0x4444444444444444444444444444444444444444";
const SOL = "So1AbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdEF";
const SOL_OTHER = SOL.replace("AbCdEf", "aBcDeF"); // the same letters in another case: another wallet
const OURS = [...OUR_EVM_WALLETS][0];
const SOLNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
let n = 0;
const at = new Map(); // tx -> ts to set
const sale = (ts, o) => { const tx = o.tx || `0x${(++n).toString(16).padStart(64, "0")}`; at.set(tx, ts); recordSale({ rail: "usdc", network: "eip155:8453", wire: "x402", ...o, tx }); return tx; };

// The three: EVM payer, $0.022 + $0.022 + $0.023 = $0.067 inside the window.
const threeTx = [sale(T0 + 1 * DAY, { slug: "weather-forecast", priceUsd: 0.022, payer: EVM }), sale(T0 + 2 * DAY, { slug: "weather-forecast", priceUsd: 0.022, payer: EVM.toLowerCase() }), sale(T0 + 3 * DAY, { slug: "fx-rate", priceUsd: 0.023, payer: EVM })];
sale(T0 - DAY, { slug: "weather-forecast", priceUsd: 0.5, payer: EVM }); // before the window
sale(T1 + 40 * DAY, { slug: "weather-forecast", priceUsd: 0.5, payer: EVM }); // after it
// Controls: B has two sales summing to $0.067; C has three summing to $0.09.
sale(T0 + 1 * DAY + 5, { slug: "hash", priceUsd: 0.03, payer: B }); sale(T0 + 2 * DAY + 5, { slug: "hash", priceUsd: 0.037, payer: B });
for (const k of [1, 2, 3]) sale(T0 + k * DAY + 9, { slug: "whois", priceUsd: 0.03, payer: C });
// Solana payers kept apart by case.
const solTx = sale(T0 + 4 * DAY, { slug: "weather-alerts", priceUsd: 0.02, payer: SOL, network: SOLNET, tx: "5SoLsig1" });
sale(T0 + 4 * DAY + 1, { slug: "weather-alerts", priceUsd: 0.02, payer: SOL_OTHER, network: SOLNET, tx: "5SoLsig2" });
// Our own, a private rail, an uncounted rail.
const oursTx = sale(T0 + 5 * DAY, { slug: "hash", priceUsd: 1, payer: OURS });
sale(T0 + 5 * DAY + 1, { slug: "whois", priceUsd: 0.05, rail: "aws", network: "aws:base", payer: null, wire: "aws", quoteUsd: 0.05, tx: "aws-payment-id-1" });
sale(T0 + 5 * DAY + 2, { slug: "hash", priceUsd: 0, rail: "pow", network: null, payer: null, wire: null, tx: "pow-row-1" });
// Seven sales of D at one ts (a page break inside a tie), and the edges.
const tieTs = T0 + 6 * DAY;
const tieTx = []; for (let i = 0; i < 7; i++) tieTx.push(sale(tieTs, { slug: "uuid", priceUsd: 0.001, payer: D }));
const atFrom = sale(T0, { slug: "edge", priceUsd: 0.001, payer: D });
const atTo = sale(T1, { slug: "edge", priceUsd: 0.001, payer: D });
await salesLedgerFlush();
{
  const f = new Database(process.env.SALES_LEDGER_DB);
  const up = f.prepare("UPDATE sales SET ts = ? WHERE tx = ?");
  f.transaction(() => { for (const [tx, ts] of at) up.run(ts, tx); })();
  f.close();
}
// Read-only: every read below (the injection attempts included) leaves the rows as they are.
const digest = () => { const f = new Database(process.env.SALES_LEDGER_DB, { readonly: true }); try { return createHash("sha256").update(JSON.stringify(f.prepare("SELECT * FROM sales ORDER BY id").all())).digest("hex"); } finally { f.close(); } };
const before = digest();
const W = { from: "2026-09-16", to: "2026-09-24T18:18:00Z" };
const all = await operatorSalesRangeAsync({ ...W, limit: "1000" });
const txs = all.rows.map((r) => r.tx);

// ---- the window, the order and the rows
ok(all.complete === true && all.nextCursor === null && all.truncated === false, "a read inside the limit is complete, with no cursor");
ok(txs.includes(atFrom) && !txs.includes(atTo), "from is inclusive, to is exclusive");
ok(all.rows.every((r) => r.tsMs >= T0 && r.tsMs < T1) && !all.rows.some((r) => r.priceUsd === 0.5), "no row outside the range (the sales before and after it are left out)");
ok(all.rows.every((r, i, a) => i === 0 || a[i - 1].tsMs < r.tsMs || (a[i - 1].tsMs === r.tsMs && a[i - 1].id < r.id)), "rows are in ts order, ties by id");
const one = all.rows.find((r) => r.tx === threeTx[0]);
ok(one && one.slug === "weather-forecast" && one.priceUsd === 0.022 && one.network === "eip155:8453" && one.payer === EVM.toLowerCase() && one.wire === "x402" && one.internal === false && one.rail === "usdc" && one.ts === new Date(T0 + DAY).toISOString() && Number.isInteger(one.id), `a row carries id, ts, slug, price, rail, network, payer, tx, wire and internal (${JSON.stringify(one)})`);
ok(!txs.includes(oursTx) && !txs.includes("pow-row-1"), "our own sale and an uncounted rail's row are not outside sales");
const aws = all.rows.find((r) => r.slug === "whois" && r.network === "aws:base");
ok(aws && aws.rail === "marketplace" && aws.tx === null && !JSON.stringify(all).includes("aws-payment-id-1"), "a private rail is named marketplace and its payment id is not returned");
const own = await operatorSalesRangeAsync({ ...W, internal: "1" });
ok(own.rows.length === 1 && own.rows[0].tx === oursTx && own.rows[0].internal === true, "internal=1 reads our own rows only");
ok((await operatorSalesRangeAsync({ ...W, internal: "all", limit: "1000" })).rows.length === all.rows.length + 1, "internal=all reads both");
ok(all.sumUsd === Math.round(all.rows.reduce((a, r) => a + r.priceUsd * 1e9, 0)) / 1e9 && all.returned === all.rows.length, `sumUsd is the returned rows' total (${all.sumUsd})`);
// ms and an offset time name the same instants as ISO with Z.
const ms = await operatorSalesRangeAsync({ from: String(T0), to: String(T1), limit: "1000" });
const off = await operatorSalesRangeAsync({ from: "2026-09-15T20:00:00-04:00", to: "2026-09-24T14:18:00-04:00", limit: "1000" });
ok(JSON.stringify(ms.rows) === JSON.stringify(all.rows) && JSON.stringify(off.rows) === JSON.stringify(all.rows), "unix ms and an ISO time with an offset read the same rows as the Z form");

// ---- pagination: a cursor never skips or repeats a row, through a tie
{
  const seen = []; let cursor; let pages = 0;
  do {
    const p = await operatorSalesRangeAsync({ ...W, limit: "3", ...(cursor ? { cursor } : {}) });
    pushAll(seen, p.rows.map((r) => r.id)); cursor = p.nextCursor; pages++;
    if (p.rows.length) ok(p.rows.length <= 3, `page ${pages} holds at most the limit`);
  } while (cursor && pages < 50);
  ok(JSON.stringify(seen) === JSON.stringify(all.rows.map((r) => r.id)), `paging by 3 reads every row once in order (${pages} pages, ${seen.length} rows)`);
  const tie = await operatorSalesRangeAsync({ ...W, payer: D, limit: "4" });
  const tie2 = await operatorSalesRangeAsync({ ...W, payer: D, limit: "4", cursor: tie.nextCursor });
  const ids = [...tie.rows, ...tie2.rows].map((r) => r.tx);
  ok(tie.rows.length === 4 && tie.nextCursor && tie.nextCursor.startsWith(`${tie.rows[3].tsMs}.`) && new Set(ids).size === ids.length && tieTx.every((t) => ids.includes(t)), "a page that ends inside a run of one ts resumes after its last row");
  const big = await operatorSalesRangeAsync({ ...W, limit: "5000" });
  ok(big.limit === 1000 && big.limitRequested === 5000, "limit is at most 1000, and a clamp is stated");
  ok((await operatorSalesRangeAsync(W)).limit === 200, "limit defaults to 200");
}

// ---- payer filter: EVM in any case, base58 only as written
{
  const upper = await operatorSalesRangeAsync({ ...W, payer: EVM });
  const lower = await operatorSalesRangeAsync({ ...W, payer: EVM.toLowerCase() });
  ok(upper.rows.length === 3 && JSON.stringify(upper.rows) === JSON.stringify(lower.rows) && threeTx.every((t) => upper.rows.some((r) => r.tx === t)) && upper.sumUsd === 0.067, `an EVM payer in checksum case and in lower case reads the same three rows, $0.067 (${upper.sumUsd})`);
  const sol = await operatorSalesRangeAsync({ ...W, payer: SOL });
  const solOther = await operatorSalesRangeAsync({ ...W, payer: SOL_OTHER });
  const solFolded = await operatorSalesRangeAsync({ ...W, payer: SOL.toLowerCase() });
  ok(sol.rows.length === 1 && sol.rows[0].tx === solTx && sol.rows[0].payer === SOL && solOther.rows.length === 1 && solOther.rows[0].payer === SOL_OTHER && solFolded.rows.length === 0, "a base58 payer reads only its own case (never case-folded)");
  ok((await operatorSalesRangeAsync({ ...W, slug: "hash" })).rows.every((r) => r.slug === "hash") && (await operatorSalesRangeAsync({ ...W, slug: "hash" })).rows.length === 2, "slug filters (our own hash sale left out)");
  ok((await operatorSalesRangeAsync({ ...W, network: SOLNET })).rows.length === 2, "network filters");
  const plans = operatorRangePlans();
  ok(plans.ts.some((d) => /USING INDEX idx_sales_ts \(ts>\? AND ts<\?\)/.test(d)) && !plans.ts.some((d) => /TEMP B-TREE/.test(d)), `the window page seeks idx_sales_ts and needs no sort (${plans.ts.join(" | ")})`);
  ok(plans.payer.some((d) => /USING INDEX idx_sales_payer/.test(d)), `the payer page seeks idx_sales_payer (${plans.payer.join(" | ")})`);
}

// ---- groups: three sales totaling $0.067 for one payer
{
  const g = await operatorSalesRangeAsync({ ...W, groupByPayer: "1", count: "3", sumUsd: "0.067" });
  ok(g.groups.length === 1 && g.groups[0].payer === EVM.toLowerCase() && g.groups[0].sales === 3 && g.groups[0].sumUsd === 0.067 && g.complete === true, `count=3 and sumUsd=0.067 find the one payer (${JSON.stringify(g.groups)})`);
  const bySum = await operatorSalesRangeAsync({ ...W, groupByPayer: "1", sumUsd: "0.067" });
  ok(bySum.groups.map((x) => x.payer).sort().join() === [B, EVM.toLowerCase()].sort().join(), "control: sumUsd alone also finds the two-sale payer");
  const byCount = await operatorSalesRangeAsync({ ...W, groupByPayer: "1", count: "3" });
  ok(byCount.groups.map((x) => x.payer).sort().join() === [C, EVM.toLowerCase()].sort().join(), "control: count alone also finds the $0.09 payer");
  const every = await operatorSalesRangeAsync({ ...W, groupByPayer: "1" });
  ok(every.groups.length >= 6 && every.matched === every.groups.length, `with neither, every payer in the range (${every.groups.length})`);
  ok((await operatorSalesRangeAsync({ ...W, groupByPayer: "1", count: "3", sumUsd: "0.0675" })).groups.length === 1 && (await operatorSalesRangeAsync({ ...W, groupByPayer: "1", count: "3", sumUsd: "0.0676" })).groups.length === 0, "the sum matches within the default half-mill tolerance, not past it");
}

// ---- the parameters: every bad value refused with a 400, and a control beside each
{
  const status = async (q) => { try { await operatorSalesRangeAsync(q); return 200; } catch (e) { return e.statusCode || 500; } };
  ok(await status({ from: "2026-09-01", to: "2026-10-02" }) === 200, "control: exactly 31 days is answered");
  ok(await status({ from: "2026-09-01", to: "2026-10-02T00:00:00.001Z" }) === 400, "more than 31 days is a 400");
  ok(await status({ to: "2026-09-20" }) === 400 && await status({ from: "2026-09-20" }) === 400, "from and to are required");
  ok(await status({ from: "2026-09-20", to: "2026-09-20" }) === 400 && await status({ from: "2026-09-21", to: "2026-09-20" }) === 400, "to must be after from");
  ok(await status({ from: "2026-09-16T00:00:00", to: "2026-09-20T00:00:00" }) === 400, "a time with no zone is refused (never read in the server's local time)");
  const INJ = ["x' OR '1'='1", "x\"; DROP TABLE sales; --", "1 OR 1=1", "x) UNION SELECT * FROM sale_feedback --", "%' --"];
  const fields = { payer: EVM, slug: "hash", network: SOLNET, internal: "0", limit: "10", cursor: `${T0 + DAY}.1`, from: W.from, to: W.to, count: "3", sumUsd: "0.067", tolerance: "0.001", groupByPayer: "1" };
  for (const [k, good] of Object.entries(fields)) {
    const base = k === "count" || k === "sumUsd" || k === "tolerance" ? { ...W, groupByPayer: "1" } : k === "groupByPayer" ? W : { ...W };
    const ctl = await status({ ...base, [k]: good });
    const codes = []; for (const v of INJ) codes.push(await status({ ...base, [k]: v }));
    const objs = [await status({ ...base, [k]: ["a", "b"] }), await status({ ...base, [k]: { toString: 1 } })];
    // groupByPayer reads only "1" or "true": any other value is the row view, answered.
    const want = k === "groupByPayer" ? 200 : 400;
    ok(ctl === 200 && codes.every((c) => c === want) && objs.every((c) => c === want), `${k}: a valid value is answered, an injection attempt and a non-string are ${want === 400 ? "refused" : "read as off"} (${ctl}; ${codes.join(",")}; ${objs.join(",")})`);
  }
  ok(await status({ ...W, cursor: `${T0 - DAY}.1` }) === 400, "a cursor outside the range is refused");
  ok(await status({ ...W, count: "3" }) === 400 && await status({ ...W, groupByPayer: "1", cursor: `${T0 + DAY}.1` }) === 400, "count without groups, and a cursor with groups, are refused");
  ok(await status({ ...W, limit: "0" }) === 400 && await status({ ...W, limit: "-1" }) === 400 && await status({ ...W, limit: "2.5" }) === 400, "limit is a whole number from 1");
  let threw = null; try { operatorSalesRangeParams({ ...W, internal: "2" }); } catch (e) { threw = e.statusCode; }
  ok(threw === 400, "internal is 0, 1 or all");
}

// ---- bounded: a walk that reaches its scan cap answers a cursor to read on
{
  _setRangeBudgetForTests({ page: 4, scanMax: 8, wallMs: 3000 });
  const p1 = await operatorSalesRangeAsync({ ...W, limit: "1000" });
  ok(p1.complete === false && p1.stoppedBy === "budget" && p1.scanned === 8 && typeof p1.nextCursor === "string", `the scan cap stops the walk with a cursor (${p1.scanned} scanned, ${p1.returned} rows)`);
  const seen = [...p1.rows.map((r) => r.id)]; let cursor = p1.nextCursor; let guard = 0;
  while (cursor && guard++ < 100) { const p = await operatorSalesRangeAsync({ ...W, limit: "1000", cursor }); pushAll(seen, p.rows.map((r) => r.id)); cursor = p.nextCursor; }
  ok(JSON.stringify(seen) === JSON.stringify(all.rows.map((r) => r.id)), "reading on from each cursor gives every row once, in order");
  const g = await operatorSalesRangeAsync({ ...W, groupByPayer: "1" });
  ok(g.complete === false && g.walkComplete === false && typeof g.scannedThrough === "string", "a group read cut by the cap says it is not complete and how far it read");
  _setRangeBudgetForTests({ page: 4, scanMax: 1e9, wallMs: 0 });
  const t = await operatorSalesRangeAsync({ ...W, limit: "1000" });
  ok(t.stoppedBy === "budget" && t.scanned === 4, "the time cap stops the walk after one page");
  _setRangeBudgetForTests();
}


// ---- the route
{
  const TOKEN = "op-range-test-token-0123456789abcdef";
  const srv = await bootServer({ stores: "op-range", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, SALES_LEDGER_DB: process.env.SALES_LEDGER_DB, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  try {
    const get = (p, h = { "X-Operator-Token": TOKEN }) => fetch(`${srv.url}${p}`, { headers: h });
    const p = `/__operator/sales-range.json?from=${W.from}&to=${encodeURIComponent(W.to)}&payer=${EVM}`;
    const anon = await get(p, {}), wrong = await get(p, { "X-Operator-Token": "nope" }), good = await get(p);
    const body = await good.json();
    ok(anon.status === 404 && wrong.status === 404, `refused without the token and with a wrong one (${anon.status}, ${wrong.status})`);
    ok(good.status === 200 && /private/.test(good.headers.get("cache-control") || "") && /no-store/.test(good.headers.get("cache-control") || ""), `answered private, no-store with the token (${good.status}, ${good.headers.get("cache-control")})`);
    ok(body.rows?.length === 3 && body.sumUsd === 0.067 && threeTx.every((t) => body.rows.some((r) => r.tx === t)), `the route reads the three rows with their tx (${body.rows?.length})`);
    const g = await (await get(`/__operator/sales-range.json?from=${W.from}&to=${encodeURIComponent(W.to)}&groupByPayer=1&count=3&sumUsd=0.067`)).json();
    ok(g.groups?.length === 1 && g.groups[0].payer === EVM.toLowerCase(), "the route's group read finds the payer");
    const r400 = await get(`/__operator/sales-range.json?from=2026-09-01&to=2026-10-03`);
    const inj = await get(`/__operator/sales-range.json?from=${W.from}&to=${encodeURIComponent(W.to)}&slug=${encodeURIComponent("x' OR '1'='1")}`);
    const dup = await get(`/__operator/sales-range.json?from=${W.from}&from=2026-09-17&to=${encodeURIComponent(W.to)}`);
    ok(r400.status === 400 && inj.status === 400 && dup.status === 400 && /31 days/.test((await r400.json()).error), `a range over 31 days, an injection attempt and a repeated parameter are 400s (${r400.status}, ${inj.status}, ${dup.status})`);
    const anon400 = await get(`/__operator/sales-range.json?from=2026-09-01&to=2026-10-03`, {});
    ok(anon400.status === 404, "without the token even a bad request reads 404 (the route is not shown)");
  } finally { await srv.stop(); }
}
ok(digest() === before, "every read (the injection attempts and the server's reads included) left the ledger's rows unchanged");

rmSync(dir, { recursive: true, force: true });
console.log(`\ntest-operator-sales-range: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

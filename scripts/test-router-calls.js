// The operator's report of paid router calls (src/router-calls.js,
// /__operator/router-calls.json): seeded records for each outcome give the
// right rows and totals, the payer splits ours from outside the way the sales
// views do (the ledger's internal mark, then the wallet lists, "unknown" when
// they cannot be read), no payer is shown whole, the store keeps what it is
// given, the route-execute handler notes what its run did, and a booted
// server records its router calls and refuses the report without the token.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

const { outcomeOf, rowOf, routerCallsReport, truncatePayer, windowOf, createRouterCallStore, keepDaysOf, OUTCOMES, MAX_DAYS, DEFAULT_DAYS, MAX_ROWS, MAX_PENDING } = await import("../src/router-calls.js");
const { noteRouterRun } = await import("../src/tools/route-execute.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// ---- outcomes ------------------------------------------------------------------
ok(outcomeOf(200, { kind: "own", ok: true, tool: "hash" }) === "own_tool", "our own tool answered: own_tool");
ok(outcomeOf(200, { searched: true, kind: "external", delivered: true }) === "outside_seller", "an outside seller delivered: outside_seller");
ok(outcomeOf(404, { searched: true }) === "no_seller", "a searched task with no seller: no_seller");
ok(outcomeOf(404, null) === "refused" && outcomeOf(409, null) === "refused" && outcomeOf(429, { searched: true }) === "refused", "an unknown slug, a cap or a pause: refused");
ok(outcomeOf(502, { searched: true, kind: "external", delivered: false }) === "failed" && outcomeOf(500, { kind: "own", ok: false }) === "failed" && outcomeOf(503, null) === "failed", "a seller or tool that did not deliver, or a server error: failed");
ok(outcomeOf(402, { kind: "external", delivered: true }) === "outside_seller", "a delivered purchase stays a purchase when the buyer's own settle failed");

// ---- the report over seeded rows -------------------------------------------------
const NOW = Date.UTC(2026, 10, 30, 12);
const OUR = "0x1111111111111111111111111111111111111111";
const OUT_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OUT_B = "So11111111111111111111111111111111111111112";
const LISTS_DOWN = "0xdddddddddddddddddddddddddddddddddddddddd";
const at = (hoursAgo) => NOW - hoursAgo * 3_600_000;
const seeded = [
  rowOf({ at: at(1), slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: OUT_A, run: { kind: "own", ok: true, tool: "hash" } }),
  rowOf({ at: at(2), slug: "route-execute-plus", status: 200, charged: true, priceUsd: 0.25, rail: "usdc", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: OUT_B, run: { searched: true, kind: "external", seller: "https://seller-one.example/api/x", chain: "eip155:8453", spentUsd: 0.02, delivered: true, sellerPaid: true, attempts: 1 } }),
  rowOf({ at: at(3), slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: OUR, run: { searched: true, kind: "external", seller: "https://seller-one.example/other", chain: "eip155:8453", spentUsd: 0.01, delivered: true, sellerPaid: true } }),
  rowOf({ at: at(4), slug: "route-execute", status: 502, charged: false, priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: OUT_A, run: { searched: true, kind: "external", seller: "https://seller-two.example", chain: "eip155:137", spentUsd: 0.03, delivered: false, attempts: 2 } }),
  rowOf({ at: at(5), slug: "route-execute-mid", status: 404, payer: OUT_A, run: { searched: true } }),
  rowOf({ at: at(6), slug: "route-execute", status: 409, payer: LISTS_DOWN, run: null }),
  rowOf({ at: at(7), slug: "route-execute-max", status: 200, charged: true, priceUsd: 0.6, rail: "usdc", network: "eip155:8453", payer: "0x2222222222222222222222222222222222222222", internal: true, run: { kind: "own", ok: true, tool: "dns-lookup" } }),
  rowOf({ at: 24 * 40, slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, payer: OUT_A, run: { kind: "own", ok: true, tool: "hash" } }),
];
seeded[seeded.length - 1].at = NOW - 40 * 86_400_000; // outside a 30-day window
ok(seeded[3].priceUsd === 0 && seeded[3].rail === null && seeded[3].charged === false, "a call that was not charged books no price, rail or network");
const isOurs = (p) => (p === OUR ? true : p === LISTS_DOWN ? null : false);
const rep = routerCallsReport(seeded, windowOf({ days: 30, now: NOW }), isOurs);
ok(rep.total === 7, `the window holds the seven calls inside it (${rep.total})`);
ok(rep.calls[0].at === new Date(at(1)).toISOString() && rep.calls.every((c, i) => i === 0 || c.at <= rep.calls[i - 1].at), "newest first");
const by = rep.byOutcome;
ok(OUTCOMES.every((o) => by[o]) && by.own_tool.calls === 2 && by.outside_seller.calls === 2 && by.no_seller.calls === 1 && by.refused.calls === 1 && by.failed.calls === 1, `totals per outcome (${JSON.stringify(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.calls])))})`);
ok(by.own_tool.chargedUsd === 0.65 && by.outside_seller.chargedUsd === 0.3 && by.failed.chargedUsd === 0 && by.outside_seller.spentUsd === 0.03 && by.failed.spentUsd === 0.03, "charged and spent totals per outcome");
const s1 = rep.bySeller["seller-one.example"], s2 = rep.bySeller["seller-two.example"];
ok(s1 && s1.calls === 2 && s1.delivered === 2 && s1.notDelivered === 0 && s1.spentUsd === 0.03 && s2 && s2.calls === 1 && s2.delivered === 0 && s2.notDelivered === 1 && s2.chains.join() === "eip155:137", `totals per seller host (${JSON.stringify(rep.bySeller)})`);
const ext = rep.calls.find((c) => c.slug === "route-execute-plus");
ok(ext.outcome === "outside_seller" && ext.seller === "seller-one.example" && ext.chain === "eip155:8453" && ext.spentUsd === 0.02 && ext.delivered === true && ext.sellerPaid === true && ext.priceUsd === 0.25 && ext.network.startsWith("solana:"), "an outside purchase row: seller host, chain, what our wallet paid, delivered, and what the buyer paid on which network");
const failedRow = rep.calls.find((c) => c.outcome === "failed");
ok(failedRow.delivered === false && failedRow.spentUsd === 0.03 && failedRow.attempts === 2 && failedRow.priceUsd === 0, "a failed purchase row: not delivered, what was signed, the attempts, nothing charged");
ok(rep.calls.find((c) => c.outcome === "own_tool").tool === "hash", "our own tool is named");
ok(rep.byPayerOrigin.ours === 2 && rep.byPayerOrigin.outside === 4 && rep.byPayerOrigin.unknown === 1, `ours (the internal mark and a wallet on our lists) vs outside, unknown when the lists cannot be read (${JSON.stringify(rep.byPayerOrigin)})`);
ok(rep.calls.find((c) => c.slug === "route-execute-max").payerOrigin === "ours" && rep.calls.find((c) => c.status === 409).payerOrigin === "unknown", "each row says whose payment it was");
const text = JSON.stringify(rep);
ok(![OUR, OUT_A, OUT_B, LISTS_DOWN].some((p) => text.includes(p)) && rep.calls[0].payer === truncatePayer(OUT_A) && /^0xaaaa…aaaa$/.test(truncatePayer(OUT_A)), "no payer is shown whole");
ok(!/seller-one\.example\/api|\/other/.test(text), "a seller is its host, never the URL bought");
let bad = 0;
for (const d of [0, -1, MAX_DAYS + 1, 1.5, "x"]) { try { windowOf({ days: d, now: NOW }); } catch (e) { if (e.statusCode === 400) bad++; } }
ok(bad === 5 && windowOf({ now: NOW }).days === DEFAULT_DAYS && windowOf({ days: "7", now: NOW }).days === 7, "?days= is a whole number from 1 to the bound (default 30)");

// ---- the store keeps what it is given ------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "router-calls-"));
  try {
    const store = createRouterCallStore({ file: join(dir, "router-calls.json"), now: () => NOW });
    ok(store.record({ slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, payer: OUT_A, run: { kind: "own", ok: true, tool: "hash" } }) === true, "a router call is recorded");
    ok(store.record({ slug: "hash", status: 200 }) === false, "a call that is not a router tier is not");
    await store.flush();
    const again = createRouterCallStore({ file: join(dir, "router-calls.json"), now: () => NOW });
    const rows = await again.rows();
    ok(rows.length === 1 && rows[0].outcome === "own_tool" && rows[0].payer === OUT_A, "a second instance reads the stored row");
    const old = createRouterCallStore({ file: join(dir, "router-calls.json"), now: () => NOW + 200 * 86_400_000 });
    old.record({ slug: "route-execute", status: 404, run: { searched: true } });
    await old.flush();
    ok((await old.rows()).length === 1, "rows past the kept days are pruned on the next write");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- a row (it holds the payer) is never kept past MAX_DAYS ----------------------
// /privacy states the period, so ROUTER_CALLS_KEEP_DAYS cannot raise it.
{
  ok(MAX_DAYS === 90 && keepDaysOf({}) === 90 && keepDaysOf({ ROUTER_CALLS_KEEP_DAYS: "400" }) === 90 && keepDaysOf({ ROUTER_CALLS_KEEP_DAYS: "45" }) === 45
    && keepDaysOf({ ROUTER_CALLS_KEEP_DAYS: "5" }) === DEFAULT_DAYS && keepDaysOf({ ROUTER_CALLS_KEEP_DAYS: "x" }) === 90 && keepDaysOf({ ROUTER_CALLS_KEEP_DAYS: "Infinity" }) === 90,
    "ROUTER_CALLS_KEEP_DAYS is held between the default window and 90 days");
  const keepDoc = JSON.parse(readFileSync(new URL("../docs/configuration.json", import.meta.url), "utf8")).vars?.ROUTER_CALLS_KEEP_DAYS;
  ok(typeof keepDoc === "string" && keepDoc.includes(`between ${DEFAULT_DAYS} and ${MAX_DAYS} (default ${MAX_DAYS})`) && !/at least/.test(keepDoc),
    `the configuration reference states the same bounds and default (${keepDoc})`);
  const dir = mkdtempSync(join(tmpdir(), "router-calls-keep-"));
  try {
    const file = join(dir, "router-calls.ndjson");
    const seed = createRouterCallStore({ file, now: () => NOW - 100 * 86_400_000, pruneEveryMs: 0 });
    seed.record({ slug: "route-execute", status: 400, payer: OUT_A });
    await seed.flush();
    const long = createRouterCallStore({ file, now: () => NOW, env: { ROUTER_CALLS_KEEP_DAYS: "400" }, pg: false, pruneEveryMs: 0 });
    ok((await long.prune()) === 1 && (await long.rows()).length === 0, "a row 100 days old is pruned even when ROUTER_CALLS_KEEP_DAYS asks for 400");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- append-only: a write costs the rows it adds, never the rows stored ----------
{
  const dir = mkdtempSync(join(tmpdir(), "router-calls-append-"));
  try {
    const file = join(dir, "router-calls.ndjson");
    // A full store: MAX_ROWS rows already on disk.
    const full = [];
    for (let i = 0; i < MAX_ROWS; i++) full.push(rowOf({ at: NOW - (MAX_ROWS - i) * 60_000, slug: "route-execute", status: 200, charged: true, priceUsd: 0.05, rail: "usdc", network: "eip155:8453", payer: OUT_A, run: { kind: "own", ok: true, tool: "hash" } }));
    writeFileSync(file, full.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const big = createRouterCallStore({ file, now: () => NOW, pruneEveryMs: 0 });
    const before = statSync(file).size;
    big.record({ slug: "route-execute", status: 404, run: { searched: true } });
    await big.flush();
    const grew = statSync(file).size - before;
    const line = JSON.stringify(rowOf({ at: NOW, slug: "route-execute", status: 404, run: { searched: true } })).length + 1;
    ok(big.stats().writes === 1 && big.stats().rowsWritten === 1 && grew === line, `one call on a full store writes one line (${grew} bytes, a line is ${line}), not the stored rows`);
    // The same on an empty store: the write is the same size whatever is stored.
    const smallFile = join(dir, "small.ndjson");
    const small = createRouterCallStore({ file: smallFile, now: () => NOW, pruneEveryMs: 0 });
    small.record({ slug: "route-execute", status: 404, run: { searched: true } });
    await small.flush();
    ok(statSync(smallFile).size === line && small.stats().rowsWritten === 1, "the write on an empty store is the same one line");
    // The report reads the same rows the same way.
    const rows = await big.rows();
    const expect = routerCallsReport(full.concat([rowOf({ at: NOW, slug: "route-execute", status: 404, run: { searched: true } })]).slice(1), windowOf({ days: 30, now: NOW + 1 }), isOurs);
    const got = routerCallsReport(rows, windowOf({ days: 30, now: NOW + 1 }), isOurs);
    ok(JSON.stringify(got) === JSON.stringify(expect), "the report over the stored rows is the report over the same rows given directly");
    ok(rows.length === MAX_ROWS && rows[rows.length - 1].status === 404, `a read before the prune holds the newest MAX_ROWS lines (${rows.length})`);
    // Retention: the prune holds MAX_ROWS and the kept days.
    ok((await big.prune()) === 1 && readFileSync(file, "utf8").trim().split("\n").length === MAX_ROWS, "the prune keeps the newest MAX_ROWS lines");
    const later = createRouterCallStore({ file, now: () => NOW + 200 * 86_400_000, pruneEveryMs: 0 });
    ok((await later.prune()) === MAX_ROWS && (await later.rows()).length === 0 && readFileSync(file, "utf8") === "", "rows past the kept days are pruned from the file");
    // Report output on the seeded fixture, through the store.
    const seededFile = join(dir, "seeded.ndjson");
    writeFileSync(seededFile, seeded.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const seededStore = createRouterCallStore({ file: seededFile, now: () => NOW, pruneEveryMs: 0 });
    ok(JSON.stringify(routerCallsReport(await seededStore.rows(), windowOf({ days: 30, now: NOW }), isOurs)) === JSON.stringify(rep), "the seeded report read through the store is unchanged");
    big.stop(); small.stop(); later.stop(); seededStore.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- a store that never takes a write: bounded pending, doubling retry, few log lines ----
{
  const dir = mkdtempSync(join(tmpdir(), "router-calls-fail-"));
  try {
    writeFileSync(join(dir, "not-a-dir"), "x");
    const logs = [];
    const store = createRouterCallStore({ file: join(dir, "not-a-dir", "router-calls.ndjson"), now: () => NOW, log: (m) => logs.push(m), pruneEveryMs: 0 });
    const delays = [];
    for (let i = 0; i < 4; i++) {
      store.record({ slug: "route-execute", status: 404, run: { searched: true } });
      ok((await store.flush()) === false, `a write that fails answers false (${i + 1})`);
      delays.push(store.stats().retryMs);
    }
    ok(delays.join() === "1000,2000,4000,8000", `the retry delay doubles (${delays.join()})`);
    for (let i = 0; i < 6; i++) await store.flush();
    ok(store.stats().retryMs === 60_000, `and stops at a minute (${store.stats().retryMs})`);
    ok(logs.length === 1, `ten failed writes log one line (${logs.length})`);
    for (let i = 0; i < MAX_PENDING + 10; i++) store.record({ slug: "route-execute", status: 404, run: { searched: true } });
    await store.flush();
    await store.flush();
    ok(store.stats().pending === MAX_PENDING && store.stats().dropped === 14, `unwritten rows stay at MAX_PENDING, the oldest dropped and counted (${store.stats().pending}, ${store.stats().dropped})`);
    ok(logs.length === 2 && /14 unwritten/.test(logs[1]) && store.stats().retryMs === 60_000, `the first drop is logged once, never a line per row or per retry (${logs.length})`);
    store.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the handler's notes ---------------------------------------------------------
{
  const req = {};
  noteRouterRun(req, { searched: true });
  noteRouterRun(req, { kind: "external", seller: "https://a.example", chain: "eip155:8453", delivered: false, sellerPaid: true, spentUsd: 0.01 });
  noteRouterRun(req, { kind: "external", seller: "https://b.example", chain: "eip155:8453", delivered: true, sellerPaid: true, spentUsd: 0.02 });
  ok(req.__routerRun.searched && req.__routerRun.seller === "https://b.example" && req.__routerRun.attempts === 2 && Math.abs(req.__routerRun.spentUsd - 0.03) < 1e-9 && req.__routerRun.delivered === true, "a run notes the last seller, the attempts and everything our wallet signed");
  noteRouterRun(null, { kind: "own" });
  ok(true, "a missing request is ignored");
}

// ---- a booted server -------------------------------------------------------------
{
  const TOKEN = "router-calls-test-token-0123456789";
  const srv = await bootServer({ stores: "router-calls", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  const base = srv.url;
  try {
    const exec = (body) => fetch(`${base}/api/route/execute`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const own = await exec({ slug: "hash", params: { text: "hello world", algo: "sha256" } });
    await own.text();
    const unknown = await exec({ slug: "no-such-tool-zz", params: {} });
    await unknown.text();
    const gap = await exec({ task: "qqzx vvbn plokm ujhy" });
    await gap.text();
    const report = async (q = "", h = { "X-Operator-Token": TOKEN }) => fetch(`${base}/__operator/router-calls.json${q}`, { headers: h });
    let body = null;
    await waitUntil(async () => (body = await (await report()).json()).total >= 3, { stepMs: 100 });
    const outcomes = (body.calls || []).map((c) => `${c.status}:${c.outcome}`).sort();
    ok(own.status === 200 && body.calls?.some((c) => c.outcome === "own_tool" && c.tool === "hash" && c.priceUsd === 0 && c.slug === "route-execute"), `a booted router call by slug is recorded as our own tool, not charged in free mode (${outcomes.join(", ")})`);
    ok(unknown.status === 404 && body.calls?.some((c) => c.status === 404 && c.outcome === "refused"), "an unknown slug is recorded as refused");
    ok(gap.status === 404 && body.byOutcome.no_seller.calls === 1 && body.calls.some((c) => c.status === 404 && c.outcome === "no_seller"), `a task with no tool for it is no_seller (status ${gap.status})`);
    ok(!JSON.stringify(body).includes("hello world") && !JSON.stringify(body).includes("qqzx"), "no request body or task text in the report");
    ok((await report()).headers.get("cache-control")?.includes("no-store"), "the report is private, no-store");
    const anon = await report("", {});
    const wrong = await report("", { "X-Operator-Token": "not-the-token" });
    ok(anon.status === 404 && wrong.status === 404, `refused without the token (${anon.status}, ${wrong.status})`);
    ok((await report("?days=0")).status === 400 && (await report(`?days=${MAX_DAYS + 1}`)).status === 400 && (await report("?days=7")).status === 200, "?days= is bounded");
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

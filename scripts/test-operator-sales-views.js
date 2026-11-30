// The operator's sales views (/__operator/sales-by-tool.json and
// /__operator/sales-by-wallet.json, src/sales-ledger.js): a seeded ledger
// gives exact per-slug and per-wallet figures, every slug with a sale (no top
// 20), our own traffic left out, a private rail counted at what the buyer
// paid and named "marketplace", a Solana payer read only in its own case, an
// EVM payer in any case, and both routes refuse without the operator token.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { bootServer } from "./lib/boot-server.js";

const dir = mkdtempSync(join(tmpdir(), "op-sales-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
const ledger = await import("../src/sales-ledger.js");
const { recordSale, operatorSalesByToolAsync, operatorSalesByWalletAsync, payerSpellings, operatorSalesWindow } = ledger;
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const EVM = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";
const SOL = "So1AbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdEF";
const SOL_LOWER = SOL.replace("AbCdEf", "aBcDeF"); // the same letters in another case, still base58
const OURS = [...OUR_EVM_WALLETS][0];
let n = 0;
const tx = () => `0x${(++n).toString(16).padStart(64, "0")}`;
const sale = (o) => recordSale({ rail: "usdc", network: "eip155:8453", wire: "x402", tx: tx(), ...o });
// 25 tools with one sale each, so a top-20 cut would show.
for (let i = 0; i < 25; i++) sale({ slug: `tool-${String(i).padStart(2, "0")}`, priceUsd: 0.001, payer: "0x1111111111111111111111111111111111111111" });
sale({ slug: "weather-forecast", priceUsd: 0.01, payer: EVM });
sale({ slug: "weather-forecast", priceUsd: 0.01, payer: EVM.toLowerCase() });
sale({ slug: "weather-alerts", priceUsd: 0.02, payer: SOL, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
sale({ slug: "weather-alerts", priceUsd: 0.02, payer: SOL_LOWER, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
sale({ slug: "weather-forecast", priceUsd: 5, payer: OURS }); // our own: left out
sale({ slug: "whois", priceUsd: 0.05, rail: "aws", network: "aws:base", payer: null, wire: null, quoteUsd: 0.05, tx: "aws-payment-id-1" });
sale({ slug: "whois", priceUsd: 0.0075, quoteUsd: 0.01, rail: "referral", network: "eip155:8453", payer: EVM });
sale({ slug: "old-tool", priceUsd: 1, payer: EVM });
// Backdate the old sale 40 days.
{ const f = new Database(process.env.SALES_LEDGER_DB); f.prepare("UPDATE sales SET ts = ? WHERE slug = 'old-tool'").run(Date.now() - 40 * 86_400_000); f.close(); }

const cat = (slug) => (slug.startsWith("weather") ? "weather" : slug === "whois" ? "web" : "data");
const byTool = await operatorSalesByToolAsync({ days: 30, categoryOf: cat });
const row = (slug) => byTool.rows.find((r) => r.slug === slug);
ok(byTool.tools === 28 && byTool.rows.length === 28, `every slug with an outside sale is listed, no top-20 cut (${byTool.tools})`);
ok(row("weather-forecast")?.sales === 2 && row("weather-forecast").revenueUsd === 0.02 && row("weather-forecast").payers === 1 && row("weather-forecast").category === "weather", `weather-forecast: two outside sales, $0.02, one payer (our $5 sale left out) (${JSON.stringify(row("weather-forecast"))})`);
ok(row("weather-alerts")?.payers === 2, "a Solana payer in two cases is two payers (never case-folded)");
ok(row("whois")?.sales === 2 && row("whois").revenueUsd === 0.06 && row("whois").payers === 1, `whois: the AWS sale and the referral sale count at what the buyer paid ($0.05 + $0.01), the AWS sale with no payer (${JSON.stringify(row("whois"))})`);
ok(!row("old-tool") && typeof row("tool-00")?.lastAt === "string", "a sale outside the window is not counted; lastAt is a time");
ok(!JSON.stringify(byTool).includes("aws-payment-id-1") && !/referral/.test(JSON.stringify(byTool)), "no payment id and no private rail name");
const weather = await operatorSalesByToolAsync({ days: 30, q: "weather", categoryOf: cat });
ok(weather.rows.map((r) => r.slug).sort().join() === "weather-alerts,weather-forecast" && weather.sales === 4, `?q=weather filters on slug or category (${weather.rows.map((r) => r.slug)})`);
ok((await operatorSalesByToolAsync({ days: 30, q: "web", categoryOf: cat })).rows.map((r) => r.slug).join() === "whois", "?q= matches a category");
const all = await operatorSalesByToolAsync({ days: "all", categoryOf: cat });
ok(all.days === "all" && all.rows.some((r) => r.slug === "old-tool"), "days=all reads the whole ledger");
let bad = 0;
for (const d of [0, 366, 1.5, "x"]) { try { operatorSalesWindow({ days: d }); } catch (e) { if (e.statusCode === 400) bad++; } }
ok(bad === 4, "days is 1 to 365 or all");

// One payer: the page read seeks the payer index, never the whole window.
{
  const plan = ledger.operatorPayerRowsPlan();
  ok(plan.some((d) => /USING INDEX idx_sales_payer \(payer=\? AND ts>\?\)/.test(d)) && !plan.some((d) => /idx_sales_ext_ts/.test(d)), `the one-payer page seeks idx_sales_payer (${plan.join(" | ")})`);
}
// One payer.
const mixed = await operatorSalesByWalletAsync({ payer: EVM.toUpperCase().replace("0X", "0x"), days: 30 });
ok(mixed.sales === 3 && mixed.revenueUsd === 0.03, `an EVM payer matches in any case: two sales and the referral sale (${mixed.sales}, $${mixed.revenueUsd})`);
const wf = mixed.bySlug.find((s) => s.slug === "weather-forecast");
ok(wf?.sales === 2 && wf.revenueUsd === 0.02 && wf.firstAt <= wf.lastAt && mixed.bySlug.find((s) => s.slug === "whois")?.revenueUsd === 0.01, "per slug: count, revenue, first and last");
ok(mixed.byRail.some((r) => r.rail === "marketplace" && r.sales === 1 && r.revenueUsd === 0.01) && mixed.byRail.some((r) => r.rail === "usdc" && r.network === "eip155:8453" && r.sales === 2) && !/referral/.test(JSON.stringify(mixed)), `per rail and network, the private rail named marketplace (${JSON.stringify(mixed.byRail)})`);
ok(mixed.daily.length === 1 && mixed.daily[0].sales === 3 && /^\d{4}-\d{2}-\d{2}$/.test(mixed.daily[0].day), "a daily count series");
ok((await operatorSalesByWalletAsync({ payer: EVM, days: "all" })).sales === 4, "days=all includes the older sale");
const sol = await operatorSalesByWalletAsync({ payer: SOL, days: 30 });
const solLower = await operatorSalesByWalletAsync({ payer: SOL_LOWER, days: 30 });
ok(sol.sales === 1 && solLower.sales === 1 && sol.payer === SOL, "a Solana payer matches only in its own case, and is answered as written");
ok((await operatorSalesByWalletAsync({ payer: OURS, days: 30 })).sales === 0, "our own wallet's sales are left out");
ok(payerSpellings(EVM)[0] === EVM.toLowerCase() && payerSpellings(SOL)[0] === SOL && payerSpellings("") === null, "spellings: EVM lowercased, base58 as written");
// Top payers.
const top = await operatorSalesByWalletAsync({ days: 30, limit: 2 });
ok(top.rows.length === 2 && top.rows[0].payer === "0x1111111111111111111111111111111111111111" && top.rows[0].sales === 25 && top.rows[0].topSlugs.length === 3, `top payers by sales, each with its top 3 slugs (${JSON.stringify(top.rows[0])})`);
ok(top.rows[1].payer === EVM.toLowerCase() && top.rows[1].sales === 3 && top.rows[1].topSlugs[0].slug === "weather-forecast" && top.rows[1].topSlugs[0].sales === 2, "the second payer's top slug");
ok(!top.rows.some((r) => r.payer === OURS.toLowerCase()), "our own wallet never ranks");

// The routes.
{
  const TOKEN = "op-sales-test-token-0123456789abcdef";
  const srv = await bootServer({ stores: "op-sales", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
  try {
    const get = (p, h = { "X-Operator-Token": TOKEN }) => fetch(`${srv.url}${p}`, { headers: h });
    for (const p of ["/__operator/sales-by-tool.json", "/__operator/sales-by-wallet.json", `/__operator/sales-by-wallet.json?payer=${EVM}`]) {
      const anon = await get(p, {}), wrong = await get(p, { "X-Operator-Token": "nope" }), good = await get(p);
      const body = await good.json();
      ok(anon.status === 404 && wrong.status === 404 && good.status === 200 && (Array.isArray(body.rows) || Array.isArray(body.bySlug)) && good.headers.get("cache-control")?.includes("no-store"), `${p}: refused without the token, private with it (${anon.status}, ${wrong.status}, ${good.status})`);
    }
    ok((await get("/__operator/sales-by-tool.json?days=0")).status === 400 && (await get("/__operator/sales-by-wallet.json?days=400")).status === 400, "a bad ?days= is a 400");
  } finally { await srv.stop(); }
}

rmSync(dir, { recursive: true, force: true });
console.log(`\ntest-operator-sales-views: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// Our x402 settled sales split into our own wallets and outside wallets
// (src/payer-origin.js, scripts/sales-by-payer-origin.js and
// /__operator/sales-by-payer-origin.json), offline on a seeded ledger.
//
// The ledger is seeded through the ledger's own writer (recordSale), so the
// internal mark is the one production writes; only the timestamps are moved
// afterwards, to spread the rows over days. Then: the split by provenance
// (the ledger's mark, the wallet lists, an environment payTo), the x402
// filter (MPP, Tempo, proof-of-work and card rows left out), one sale per
// Solana settlement, the window, the refusal when the wallet lists cannot be
// read, read-only access, counts with no address or amount, the CLI's CI
// refusal, and the operator route (404 without the token, the split with it).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { childJson } from "./lib/child-json.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "a402-payer-origin-"));
const FILE = join(dir, "agent402-sales.db");
process.env.SALES_LEDGER_DB = FILE;
const { recordSale, x402SalesWindow, salesLedgerFlush } = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");
const { X402_SALE_WIRES, splitSalesByOrigin, ourPayers, windowOf, x402SalesSql } = await import("../src/payer-origin.js");
const { salesByPayerOrigin } = await import("./sales-by-payer-origin.js");
const { ownWalletMatch } = await import("../src/own-wallets.js");
const { GATEWAY_WIRE } = await import("../src/gateway-wire.js");
const { BATCH_WIRE } = await import("../src/batch-settlement.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// Rows are dated back from the run itself, so the CLI and the route (which read the clock) see them.
const NOW = Date.now() - 60_000;
const DAY = 86_400_000;
const BURNER = [...OUR_EVM_WALLETS].find((w) => w.startsWith("0x902d"));
const ENV_PAYTO = "0x1111111111111111111111111111111111111111";
const OUT_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OUT_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SOL_TX = "5".repeat(88);
ok(!!BURNER, "the canary burner is on the internal wallet list");
ok(X402_SALE_WIRES.includes("x402") && X402_SALE_WIRES.includes(GATEWAY_WIRE) && X402_SALE_WIRES.includes(BATCH_WIRE), "the x402 wires are the ones the server books x402 settlements under");

// [days ago, sale] in id order.
const SEED = [
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "base", payer: OUT_A, tx: "0x01", wire: "x402" }],
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "base", payer: OUT_A, tx: "0x02", wire: "x402" }],
  [2, { slug: "hash", priceUsd: 0.001, rail: "usdc", network: "base", payer: OUT_B, tx: "0x03", wire: GATEWAY_WIRE }],
  // Our own: the burner (marked by the ledger), a heartbeat-token call, and an env payTo (unmarked at write).
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "base", payer: BURNER, tx: "0x04", wire: "x402" }],
  [2, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "solana", payer: null, tx: "6".repeat(88), wire: "x402", synthetic: true }],
  [2, { slug: "uuid", priceUsd: 0.001, rail: "usdc", network: "base", payer: ENV_PAYTO, tx: "0x05", wire: BATCH_WIRE }],
  // A Solana settlement (no payer named); booked a second time below.
  [3, { slug: "hash", priceUsd: 0.001, rail: "usdc", network: "solana", payer: null, tx: SOL_TX, wire: "x402" }],
  // Not x402: MPP wires, a pre-wire Tempo row, proof-of-work and card.
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "tempo", payer: OUT_A, tx: "0x06", wire: "mpp-tempo" }],
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "base", payer: OUT_A, tx: "0x07", wire: "mpp" }],
  [1, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "tempo", payer: OUT_B, tx: "0x08", wire: null }],
  [1, { slug: "dns", priceUsd: 0, rail: "pow", network: null, payer: null, tx: null, wire: null }],
  [1, { slug: "report", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_1", wire: "stripe-checkout" }],
  // Outside the 7-day window.
  [9, { slug: "dns", priceUsd: 0.001, rail: "usdc", network: "base", payer: OUT_B, tx: "0x09", wire: "x402" }],
];
{
  const db = new Database(FILE);
  const setTs = db.prepare("UPDATE sales SET ts = ? WHERE id = (SELECT MAX(id) FROM sales)");
  for (const [ago, sale] of SEED) { recordSale(sale); await salesLedgerFlush(); setTs.run(NOW - ago * DAY); }
  // The writer books one sale per Solana settlement; a row from before that
  // rule can still hold a second, which every reader counts once.
  db.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) SELECT ts, slug, price_usd, rail, network, payer, tx, internal, wire FROM sales WHERE tx = ?").run(SOL_TX);
  ok(db.prepare("SELECT COUNT(*) AS n FROM sales").get().n === SEED.length + 1 && db.prepare("SELECT COUNT(*) AS n FROM sales WHERE tx = ?").get(SOL_TX).n === 2, "the ledger holds every seeded sale and the repeat row");
  db.close();
}

const env = { ...process.env, WALLET_ADDRESS: ENV_PAYTO, SALES_LEDGER_DB: FILE, STATE_DATABASE_URL: "" };
const match = (p) => ownWalletMatch(p, { env });
const hashOf = () => createHash("sha256").update(readFileSync(FILE)).digest("hex");
const before = hashOf();

const r = await salesByPayerOrigin({ days: 7, db: FILE, env, now: NOW });
ok(r.window.days === 7 && r.rails === "x402", "the answer names its window and rail");
ok(r.outside.sales === 4 && r.outside.buyers === 2 && r.outside.salesWithoutPayer === 1,
  `outside: two wallets' three sales and one payerless Solana sale counted once (${JSON.stringify(r.outside)})`);
ok(r.ours.sales === 3 && r.ours.buyers === 2 && r.ours.markedInLedger === 2 && r.ours.byWalletList === 1,
  `ours: the burner and the heartbeat call marked by the ledger, the env payTo by the wallet lists (${JSON.stringify(r.ours)})`);
const d1 = r.daily.find((d) => d.day === new Date(NOW - DAY).toISOString().slice(0, 10));
ok(r.daily.length === 3 && d1?.outside.sales === 2 && d1?.outside.buyers === 1 && d1?.ours.sales === 1, `daily counts per UTC day (${JSON.stringify(r.daily)})`);
const text = JSON.stringify(r);
ok(!/0x[0-9a-f]{4}|[1-9A-HJ-NP-Za-km-z]{32,}/i.test(text) && !/usd|price|amount/i.test(text), "counts only: no address and no amount in the answer");
ok(hashOf() === before, "the ledger file is unchanged by the read");

// The in-process reader (the operator route's) returns the same rows.
const w = windowOf({ days: 7, now: NOW });
const rows = x402SalesWindow(w.fromMs, w.toMs);
ok(rows.length === 7, `x402SalesWindow returns the seven x402 sales in the window (${rows.length})`);
const viaModule = splitSalesByOrigin(rows, await ourPayers(rows.map((x) => x.payer), match), w);
ok(JSON.stringify(viaModule) === JSON.stringify(r), "the in-process split equals the script's");

// Provenance only: without the env payTo, that wallet is outside.
const bare = await salesByPayerOrigin({ days: 7, db: FILE, env: { ...env, WALLET_ADDRESS: "" }, now: NOW });
ok(bare.ours.sales === 2 && bare.outside.buyers === 3, "a wallet on no list and unmarked by the ledger is outside");
// Unreadable lists refuse the split.
const refused = await salesByPayerOrigin({ days: 7, db: FILE, env, now: NOW, match: async () => null });
ok(typeof refused.refused === "string" && !("outside" in refused), "unreadable wallet lists refuse the split (never read as outside)");
// The window bound.
for (const days of [0, 91, "x", -1]) {
  let threw = null;
  try { await salesByPayerOrigin({ days, db: FILE, env, now: NOW }); } catch (e) { threw = e; }
  ok(threw && threw.statusCode === 400, `days=${days} is refused`);
}
ok((await salesByPayerOrigin({ days: 30, db: FILE, env, now: NOW })).outside.sales === 5, "a wider window takes the older sale");
ok(/\$1/.test(x402SalesSql("s", (i) => `$${i}`)) && !/\$1/.test(x402SalesSql("s")), "the SQL takes either placeholder style");

// The CLI: refused under CI; otherwise one JSON line, read-only.
const cli = (extra, cienv) => spawnSync(process.execPath, [join(ROOT, "scripts/sales-by-payer-origin.js"), "--db", FILE, ...extra], { env: { ...env, ...cienv }, encoding: "utf8" });
const underCi = cli(["--json"], { CI: "true" });
ok(underCi.status === 1 && /refused under CI/.test(underCi.stderr) && !underCi.stdout.trim(), "the CLI is refused under CI and prints nothing");
const run = cli(["--json", "--days", "10"], { CI: "" });
let out = null;
try { out = childJson(run.stdout); } catch { /* reported below */ }
ok(run.status === 0 && out?.outside?.sales === 5 && out?.ours?.sales === 3, `the CLI prints the split (exit ${run.status})`);
ok(cli(["--days", "500"], { CI: "" }).status === 1 && cli(["--bogus"], { CI: "" }).status === 1, "a bad argument exits 1");
const plain = execFileSync(process.execPath, [join(ROOT, "scripts/sales-by-payer-origin.js"), "--db", FILE, "--days", "10"], { env: { ...env, CI: "" }, encoding: "utf8" });
ok(/ours:\s+3 sales, 2 buyers/.test(plain) && !/0x/.test(plain), `the text report states counts only (${plain.split("\n")[1]})`);
ok(hashOf() === before, "the ledger file is still unchanged after the CLI runs");

// The operator route: not found without the token, the split with it.
const TOKEN = "t".repeat(40);
const srv = await bootServer({ stores: "payer-origin", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, SALES_LEDGER_DB: FILE, WALLET_ADDRESS: ENV_PAYTO, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" } });
try {
  const anon = await fetch(`${srv.url}/__operator/sales-by-payer-origin.json`);
  ok(anon.status === 404, `without the token the route is not found (${anon.status})`);
  const res = await fetch(`${srv.url}/__operator/sales-by-payer-origin.json?days=10`, { headers: { "X-Operator-Token": TOKEN } });
  const j = await res.json();
  ok(res.status === 200 && /no-store/.test(res.headers.get("cache-control") || "") && j.outside?.sales === 5 && j.ours?.sales === 3,
    `with the token the route answers the split, private and uncached (${res.status}, ${JSON.stringify({ ours: j.ours, outside: j.outside })})`);
  const bad = await fetch(`${srv.url}/__operator/sales-by-payer-origin.json?days=0`, { headers: { "X-Operator-Token": TOKEN } });
  ok(bad.status === 400, "a bad window answers 400");
} finally {
  await srv.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

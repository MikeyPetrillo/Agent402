#!/usr/bin/env node
// Our x402 settled sales for a window, split into our own wallets and outside
// wallets, with sales and distinct buyers per UTC day (src/payer-origin.js has
// the rule). Read-only on the ledger: a READ ONLY transaction on the state
// database, or the ledger file opened read-only. Counts only: no amount and no
// address is printed.
//
//   STATE_DATABASE_URL=... node scripts/sales-by-payer-origin.js [--days 7] [--json]
//   node scripts/sales-by-payer-origin.js --db <agent402-sales.db> [--days 7] [--json]
//
// With neither, SALES_LEDGER_DB names the file. Exit 0 with the split, 1 on a
// bad argument or an unreadable ledger, 2 when the wallet lists cannot be read
// (the split is refused rather than guessed). Refused under CI: the counts are
// for the operator, never a CI log.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { x402SalesSql, windowOf, ourPayers, splitSalesByOrigin } from "../src/payer-origin.js";

function parseArgs(argv) {
  const out = { days: 7, json: false, db: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--days") out.days = argv[++i];
    else if (a.startsWith("--days=")) out.days = a.slice(7);
    else if (a === "--db") out.db = argv[++i];
    else if (a.startsWith("--db=")) out.db = a.slice(5);
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function readRowsPg(url, schema, window) {
  const { default: pg } = await import("pg");
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error("STATE_DB_SCHEMA is not a schema name");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const r = await client.query(x402SalesSql(`${schema}.sales`, (i) => `$${i}`), [window.fromMs, window.toMs]);
    await client.query("ROLLBACK");
    return r.rows.map((x) => ({ ts: Number(x.ts), payer: x.payer, internal: Number(x.internal) }));
  } finally {
    await client.end().catch(() => {});
  }
}

async function readRowsFile(file, window) {
  if (!existsSync(file)) throw new Error("ledger file not found");
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(x402SalesSql("sales")).all(window.fromMs, window.toMs);
  } finally {
    db.close();
  }
}

/** The split for a ledger, read-only. `match` defaults to the live wallet lists. */
export async function salesByPayerOrigin({ days = 7, db = null, env = process.env, now = Date.now(), match = null } = {}) {
  const window = windowOf({ days, now });
  const file = db || (env.STATE_DATABASE_URL ? null : env.SALES_LEDGER_DB || null);
  if (!file && !env.STATE_DATABASE_URL) throw new Error("name the ledger: STATE_DATABASE_URL, --db <file> or SALES_LEDGER_DB");
  const rows = file ? await readRowsFile(file, window) : await readRowsPg(env.STATE_DATABASE_URL, String(env.STATE_DB_SCHEMA || "state").trim(), window);
  const matcher = match || (await import("../src/own-wallets.js")).ownWalletMatch;
  const ours = await ourPayers(rows.map((r) => r.payer), (p) => matcher(p, { env }));
  if (!ours) return { refused: "the internal wallet lists could not be read; no sale is classified" };
  return splitSalesByOrigin(rows, ours, window);
}

function printText(r) {
  const side = (b) => `${b.sales} sales, ${b.buyers} buyers${b.salesWithoutPayer ? ` (${b.salesWithoutPayer} sales name no payer)` : ""}`;
  console.log(`x402 settled sales, ${r.window.days} days (${r.window.from} to ${r.window.to})`);
  console.log(`  ours:    ${side(r.ours)}; ${r.ours.markedInLedger} marked in the ledger, ${r.ours.byWalletList} by the wallet lists`);
  console.log(`  outside: ${side(r.outside)}`);
  for (const d of r.daily) console.log(`  ${d.day}  ours ${d.ours.sales}/${d.ours.buyers}  outside ${d.outside.sales}/${d.outside.buyers}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  if (process.env.CI) { console.error("sales-by-payer-origin: refused under CI (operator counts never go to a CI log)"); process.exit(1); }
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`sales-by-payer-origin: ${e.message}`); process.exit(1); }
  try {
    const r = await salesByPayerOrigin({ days: args.days, db: args.db });
    if (r.refused) { console.error(`sales-by-payer-origin: ${r.refused}`); process.exit(2); }
    if (args.json) console.log(JSON.stringify(r)); else printText(r);
    process.exit(0);
  } catch (e) {
    // The message only: a driver error can carry the connection string.
    console.error(`sales-by-payer-origin: ${String(e?.message || e).replace(/postgres(?:ql)?:\/\/\S+/gi, "<database url>")}`);
    process.exit(1);
  }
}

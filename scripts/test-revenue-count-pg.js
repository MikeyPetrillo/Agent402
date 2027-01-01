// scripts/test-revenue-count.js's cases on the state database, with two
// instances finishing the Solana history pass side by side and a fresh one
// reading the same totals.
//
//   STATE_DATABASE_URL=... node scripts/test-revenue-count-pg.js
import "./lib/own-stats.js"; // a stats store of its own (see the file)
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { requireTestPg } from "./lib/test-pg.js";

requireTestPg({ label: "test-revenue-count-pg" });
const dir = mkdtempSync(join(tmpdir(), "a402-revcount-pg-"));
Object.assign(process.env, {
  REVENUE_EARLIER_PURCHASES: ` 0x${"9".repeat(64)}, not-a-hash`,
  REVENUE_LEDGER_DB: join(dir, "agent402-revenue.db"), SALES_LEDGER_DB: join(dir, "agent402-sales.db"),
  SOLANA_RPCS: "http://127.0.0.1:9/solana,http://127.0.0.1:9/other", SOLANA_RPC_URL: "http://127.0.0.1:9/keyed", SOLANA_HISTORY_PUBLIC_RPCS: "", SOLANA_HISTORY_CACHE: "0",
});
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const realFetch = globalThis.fetch;
const sdb = await import("../src/state-db.js");
try {
  const { SOL_WALLET, solanaCases, purchaseCases, cardCases } = await import("./lib/revenue-count-cases.js");
  const L = await import("../src/revenue-ledger.js");
  const S = await import("../src/sales-ledger.js");
  const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");
  await L.ledgerStoreReady();
  const again = async (name) => {
    mkdirSync(join(dir, name), { recursive: true });
    process.env.REVENUE_LEDGER_DB = join(dir, name, "agent402-revenue.db");
    const m = await import(`../src/revenue-ledger.js?boot=${name}`);
    await m.ledgerStoreReady();
    return m;
  };
  const second = await again("second");
  const DB = sdb.stateDbSchema();
  const q = async (sql, p = []) => (await sdb.stateQuery(sql, p)).rows;
  let armed = 0;
  await solanaCases({
    ok, L, second,
    // Arms the nth cursor write from now to fail, once; 0 disarms and says whether one failed.
    failWrite: async (n) => {
      if (n) {
        armed = n;
        await q(`CREATE SEQUENCE IF NOT EXISTS ${DB}.test_writes`);
        await q(`ALTER SEQUENCE ${DB}.test_writes RESTART`);
        await q(`CREATE OR REPLACE FUNCTION ${DB}.test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('${DB}.test_writes') = ${Number(n)} THEN RAISE EXCEPTION 'test: write refused'; END IF; RETURN NEW; END $$`);
        return q(`CREATE TRIGGER test_fail BEFORE INSERT ON ${DB}.revenue_cursors FOR EACH ROW EXECUTE FUNCTION ${DB}.test_fail()`);
      }
      const at = Number((await q(`SELECT last_value FROM ${DB}.test_writes`))[0].last_value);
      await q(`DROP TRIGGER test_fail ON ${DB}.revenue_cursors`);
      return at >= armed;
    },
    cursor: async (w) => (await q(`SELECT * FROM ${DB}.revenue_cursors WHERE chain = 'solana' AND wallet = $1`, [w]))[0],
    setCursor: async (c) => {
      if (!c.clear) return q(`UPDATE ${DB}.revenue_cursors SET newest_sig = $1 WHERE chain = 'solana' AND wallet = $2`, [c.newest_sig, c.wallet]);
      // The server never deletes a cursor, so its readers' mirror only gains rows: clear that copy here too.
      const f = new Database(join(dir, "agent402-revenue.db")); f.prepare("DELETE FROM cursors WHERE chain = 'solana' AND wallet = ?").run(c.wallet); f.close();
      return q(`DELETE FROM ${DB}.revenue_cursors WHERE chain = 'solana' AND wallet = $1`, [c.wallet]);
    },
    drop: (ids) => {
      // Nor does it ever delete a transfer: the readers' mirror is cleared here as well.
      const f = new Database(join(dir, "agent402-revenue.db")); f.prepare("DELETE FROM transfers WHERE txid IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids)); f.close();
      return q(`DELETE FROM ${DB}.revenue_transfers WHERE txid = ANY($1::text[])`, [ids]);
    },
    stored: async () => (await q(`SELECT txid FROM ${DB}.revenue_transfers WHERE chain = 'solana' AND wallet = $1`, [SOL_WALLET])).map((r) => r.txid),
  });
  await purchaseCases({ ok, L, S, ours: [...OUR_EVM_WALLETS][0] });
  await cardCases({ ok, L, S });
  const wallets = { walletAddress: "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", solanaWallet: SOL_WALLET };
  const fresh = await again("fresh");
  await L.refreshLedgerMirror();
  const a = L.ledgerSummary(wallets), b = fresh.ledgerSummary(wallets);
  ok(a.allTimeExternalAllUsd === b.allTimeExternalAllUsd && a.allTimeExternalAllCount === b.allTimeExternalAllCount, `a container that boots later reads the same headline ($${b.allTimeExternalAllUsd})`);
} catch (e) { fail++; console.error("FAIL - threw", e); }
finally {
  globalThis.fetch = realFetch;
  await sdb.__dropStateSchema().catch(() => {});
  await sdb.closeStateDb();
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `FAIL: ${pass} passed, ${fail} failed` : `OK: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);

// What the all-time revenue figure counts, offline, on the SQLite file:
//   - the Solana read loses no payment when more land between two ticks than
//     one page holds, resumes a limited or failed tick, and its one history
//     pass reads only what is not stored;
//   - a transfer above the per-call ceiling counts only when it settled an
//     outside sale, whichever of the two is written first;
//   - card payments are in the headline once.
// The same cases run on the state database in scripts/test-revenue-count-pg.js.
//
//   node scripts/test-revenue-count.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "a402-revcount-"));
Object.assign(process.env, {
  REVENUE_EARLIER_PURCHASES: ` 0x${"9".repeat(64)}, not-a-hash`,
  REVENUE_LEDGER_DB: join(dir, "ledger.db"), SALES_LEDGER_DB: join(dir, "sales.db"),
  SOLANA_RPCS: "http://127.0.0.1:9/solana,http://127.0.0.1:9/other", SOLANA_RPC_URL: "http://127.0.0.1:9/keyed", SOLANA_HISTORY_PUBLIC_RPCS: "", SOLANA_HISTORY_CACHE: "0",
});
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const realFetch = globalThis.fetch;
try {
  const { SOL_WALLET, solanaCases, purchaseCases, cardCases } = await import("./lib/revenue-count-cases.js");
  const L = await import("../src/revenue-ledger.js");
  const S = await import("../src/sales-ledger.js");
  const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");
  const db = new Database(process.env.REVENUE_LEDGER_DB);
  await solanaCases({
    ok, L,
    cursor: (w) => db.prepare("SELECT * FROM cursors WHERE chain = 'solana' AND wallet = ?").get(w),
    setCursor: (c) => (c.clear ? db.prepare("DELETE FROM cursors WHERE chain = 'solana' AND wallet = ?").run(c.wallet) : db.prepare("UPDATE cursors SET newest_sig = ? WHERE chain = 'solana' AND wallet = ?").run(c.newest_sig, c.wallet)),
    drop: (ids) => { for (const id of ids) db.prepare("DELETE FROM transfers WHERE txid = ?").run(id); },
    stored: () => db.prepare("SELECT txid FROM transfers WHERE chain = 'solana' AND wallet = ?").pluck().all(SOL_WALLET),
  });
  await purchaseCases({ ok, L, S, ours: [...OUR_EVM_WALLETS][0] });
  await cardCases({ ok, L, S });
  // Our own first card payment over MPP was booked with no payer, as an outside sale: the next start marks it ours.
  const own = { slug: "gateway", priceUsd: 0.5, rail: "usdc", network: "stripe", payer: null, tx: "pi_3U8VOXRaPcokjIwV0WvAvBAb", wire: "mpp-stripe" };
  const n0 = S.mppCardPayments().externalCount;
  await S.recordSale(own);
  const booked = S.mppCardPayments().externalCount;
  const restarted = await import("../src/sales-ledger.js?boot=again");
  ok(booked === n0 + 1 && restarted.mppCardPayments().externalCount === n0, "our own first card payment over MPP leaves the outside count at the next start");
  db.close();
} catch (e) { fail++; console.error("FAIL - threw", e); }
finally { globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); }
console.log(fail ? `FAIL: ${pass} passed, ${fail} failed` : `OK: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);

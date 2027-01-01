// The refund ledger against a REAL Postgres (STATE_DATABASE_URL; CI fails
// without it): the SQLite file is imported once at the first boot with the
// database on and never again, every write lands in Postgres (and in the file,
// write-through) before its promise resolves, a fresh process reads the table
// and not the file, and exactly one claimer wins an owed row however many
// containers try at once.
//
//   STATE_DATABASE_URL=postgres://... node scripts/test-refund-ledger-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { childJson } from "./lib/child-json.js";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-refund-ledger-pg" });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = mkdtempSync(join(tmpdir(), "refunds-pg-"));
const FILE = join(DIR, "agent402-refunds.db");
process.env.REFUND_DB_DIR = DIR;
process.env.LEDGER_MIRROR_MARGIN_MS = "400";

// The file a volume would hold: three debts written by the file-only build.
{
  const f = new Database(FILE);
  f.exec(`CREATE TABLE refunds (id INTEGER PRIMARY KEY AUTOINCREMENT, evidence TEXT NOT NULL UNIQUE, slug TEXT NOT NULL, network TEXT, payer TEXT, priceUsd REAL NOT NULL DEFAULT 0, httpStatus INTEGER, synthetic INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'owed', paidTx TEXT, note TEXT, createdAt INTEGER NOT NULL, resolvedAt INTEGER, wire TEXT, hangupReason TEXT, claimedAt INTEGER)`);
  const ins = f.prepare("INSERT INTO refunds (evidence, slug, network, payer, priceUsd, httpStatus, synthetic, status, paidTx, note, createdAt, resolvedAt, wire) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
  ins.run("0xfile1", "hash", "eip155:8453", "0xAbCd000000000000000000000000000000000001", 0.001, 502, 0, "owed", null, null, Date.now() - 3 * 86_400_000, null, "x402");
  ins.run("0xfile2", "uuid", "eip155:8453", "0xAbCd000000000000000000000000000000000002", 0.002, 500, 0, "paid", "0xrefund2", "sent", Date.now() - 2 * 86_400_000, Date.now() - 86_400_000, "x402");
  ins.run("ALGO-file3", "t", "algorand:mainnet", "MiXeDcAsEaDdReSs", 0.003, 500, 1, "owed", null, null, Date.now() - 1000, null, "x402");
  f.close();
}

const sdb = await import("../src/state-db.js");
const rl = await import("../src/refund-ledger.js");
const { lostAnswerDebt } = await import("../src/idempotency-files.js");
const T = `${sdb.stateDbSchema()}.refunds`;
const pgRows = async (where = "TRUE", params = []) => (await sdb.stateQuery(`SELECT * FROM ${T} WHERE ${where} ORDER BY id`, params)).rows;

try {
  ok(rl.refundLedgerBackend === "pg", "the ledger reports the database backend");
  await rl.refundLedgerReady();

  // ---- (1) import once --------------------------------------------------------
  const all = rl.listRefunds({ status: "all" });
  ok(all.length === 3 && all.map((r) => r.evidence).sort().join() === "0xfile1,0xfile2,ALGO-file3", `the file's rows are imported and readable (${all.length})`);
  ok(all.find((r) => r.evidence === "ALGO-file3")?.payer === "MiXeDcAsEaDdReSs", "a case-sensitive address survives the import verbatim");
  ok(all.find((r) => r.evidence === "0xfile2")?.status === "paid" && all.find((r) => r.evidence === "0xfile2")?.paidTx === "0xrefund2", "a paid row keeps its status and outbound tx");
  const mark = await sdb.imports.done("agent402-refunds.db");
  ok(mark && mark.source === FILE, "the import is marked under the file's basename");
  ok((await pgRows()).length === 3 && (await pgRows()).map((r) => Number(r.id)).join() === "1,2,3", "Postgres holds the rows with the file's ids");
  ok(rl.refundTotals().owed.n === 2 && rl.refundTotals().paid.n === 1, "totals read from the mirror");
  ok(rl.refundAlarmStatus({ owedHours: 48 }).status === "aging", "the alarm sees the three-day-old debt");

  // ---- M2: the first refresh after an import does not pull the import again --
  {
    const src = `
      const rl = await import(${JSON.stringify(join(ROOT, "src/refund-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await rl.refundLedgerReady();
      const n = await rl.refundLedgerRefresh();
      console.log(JSON.stringify({ n, imported: rl.listRefunds({ status: "all" }).length }));
      await sdb.__dropStateSchema(); await sdb.closeStateDb(); process.exit(0);
    `;
    const out = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], {
      env: { ...process.env, STATE_DB_SCHEMA: `${sdb.stateDbSchema()}_imp`, LEDGER_MIRROR_MARGIN_MS: "60000", LEDGER_MIRROR_REFRESH_MS: "1000000000" }, cwd: ROOT, encoding: "utf8",
    }));
    ok(out.imported === 3 && out.n === 0, `M2: the first refresh after an import pulls none of the imported rows (${out.n}; mirror holds ${out.imported})`);
  }

  // ---- (2) writes land in Postgres before the promise resolves ---------------
  const row = { slug: "hash", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000009", priceUsd: 0.004, tx: "0xnew1", httpStatus: 502, wire: "x402" };
  const p = rl.recordRefundOwed(row);
  ok(typeof p?.then === "function", "recordRefundOwed returns a promise in database mode");
  ok((await p) === true, "the first record creates the debt");
  ok((await pgRows("evidence = $1", ["0xnew1"])).length === 1, "the debt is in Postgres when the promise resolves");
  ok((await rl.recordRefundOwed(row)) === false, "the same evidence again is a no-op (unique evidence)");
  ok((await pgRows("evidence = $1", ["0xnew1"])).length === 1, "still one row");
  ok(rl.refundByEvidence("0xnew1")?.status === "owed" && Number(rl.refundByEvidence("0xnew1").id) === 4, "the mirror has the landed row with its Postgres id");
  const fileNow = new Database(FILE, { readonly: true });
  const ft = fileNow.prepare("SELECT id, status FROM refunds WHERE evidence = ?").get("0xnew1");
  fileNow.close();
  ok(ft && ft.id === 4 && ft.status === "owed", "write-through: the landed row is also in the SQLite file with the same id");

  // ---- (3) exactly one claimer wins an owed row ------------------------------
  const id = Number(rl.refundByEvidence("0xnew1").id);
  const other = sdb.stateQuery(`UPDATE ${T} SET status = 'sending', note = 'other container', claimed_at = $2 WHERE id = $1 AND status = 'owed' RETURNING id`, [id, Date.now()]);
  const mine = rl.claimRefundForSend(id, "this container");
  const [o, m] = await Promise.all([other, mine]);
  ok((o.rowCount > 0) !== (m === true), `exactly one of two concurrent claimers wins (other=${o.rowCount > 0}, mine=${m})`);
  ok(rl.refundByEvidence("0xnew1")?.status === "sending", "the mirror shows the row as sending either way");
  ok((await rl.claimRefundForSend(id, "again")) === false, "a sending row cannot be claimed again");
  ok((await rl.markRefundPaid(id, "undefined")) === false, "a non-evidence outbound tx is refused");
  ok((await rl.markRefundPaid(id, "0xout1", "sent")) === true, "a sending row is marked paid with its outbound tx");
  ok((await pgRows("id = $1", [id]))[0].status === "paid" && (await pgRows("id = $1", [id]))[0].paid_tx === "0xout1", "paid in Postgres");
  ok((await rl.markRefundVoid(id, "no")) === false, "a paid row is never voided");
  ok((await rl.voidOwedOnClaim("0xfile1", "claimed on retry")) === true, "an owed row is voided on a served claim");
  ok((await rl.voidOwedOnClaim("0xfile1", "claimed on retry")) === false, "a void row is not voided twice");
  ok((await rl.releaseStuckSend(id, "checked")) === false, "release touches only a sending row");
  ok(rl.refundTotals().paid.n === 2 && rl.refundTotals().void.n === 1 && rl.refundTotals().owed.n === 1, `totals after the transitions (${JSON.stringify(rl.refundTotals())})`);
  // Note rewrites, keyed on the current note.
  {
    // The large crawl's one row a settlement: the unread pages, then the lost
    // answer for the same transaction, raise that row (never a second row,
    // never lower); another tool's duplicate stays dropped.
    const t = "0x" + "e7".repeat(32);
    const base = { slug: "site-crawl-large", network: "eip155:8453", payer: "0xAbCd0000000000000000000000000000000000c7", tx: t };
    ok((await rl.recordRefundOwed({ ...base, priceUsd: 0.14, httpStatus: 200, note: "site-crawl-large-unread: 30 of 100 pages requested at https://a.example" })) === true, "crawl: the unread pages are booked");
    ok((await rl.recordRefundOwed({ ...base, priceUsd: 0.2, httpStatus: 500 })) === true, "crawl: the lost answer raises that row");
    ok((await rl.recordRefundOwed({ ...base, priceUsd: 0.14, httpStatus: 200, note: "site-crawl-large-unread: again" })) === false, "crawl: a smaller resend changes nothing");
    const got = await pgRows("evidence = $1", [t]);
    ok(got.length === 1 && Number(got[0].price_usd) === 0.2 && Number(got[0].http_status) === 500 && String(got[0].note).startsWith("site-crawl-large-unread: undelivered"), `crawl: one database row at the whole charge (${JSON.stringify(got.map((r) => [r.price_usd, r.note]))})`);
    const o = "0x" + "e8".repeat(32);
    await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: base.payer, priceUsd: 0.01, tx: o, httpStatus: 502 });
    ok((await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: base.payer, priceUsd: 0.05, tx: o, httpStatus: 500 })) === false && Number((await pgRows("evidence = $1", [o]))[0].price_usd) === 0.01, "control: another tool's duplicate is not raised");
  }
  {
    // A row raised by a lost kept answer carries its reason with its note: held in the lookup and in the refund run alike.
    {
      const { publicRefundStatusOf } = await import("../src/refund-status-word.js");
      const own = { slug: "site-crawl-large", network: "eip155:8453", payer: "0xAbCd0000000000000000000000000000000000c7", tx: "0x" + "d9".repeat(32) };
      await rl.recordRefundOwed({ ...own, priceUsd: 0.14, httpStatus: 200, note: "site-crawl-large-unread: 30 of 100 pages requested at https://a.example" });
      ok((await rl.recordRefundOwed(lostAnswerDebt({ ...own, priceUsd: 0.2 }, { lost: true }))) === true, "crawl: a lost kept answer raises the row");
      const [r] = await pgRows("evidence = $1", [own.tx]);
      ok(Number(r.price_usd) === 0.2 && r.hangup_reason === "kept answer lost" && publicRefundStatusOf(rl.refundByEvidence(own.tx)) === "held", `and the row says why, in Postgres and the mirror (${r.hangup_reason})`);
    }
    // The crawl's unread pages keyed apart (`<tx>#unread`): a hang-up debt for
    // the same settlement books the rest, and the resend that serves the stored
    // answer voids only that, in either order; at most one unread row a settlement.
    const { RESEND_SERVED_NOTE } = await import("../src/idempotency.js");
    const payer = "0xAbCd0000000000000000000000000000000000c8";
    const unread = (t, usd) => rl.recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer, tx: t, priceUsd: usd, httpStatus: 200, note: "site-crawl-large-unread: 100 of 500 pages requested at https://a.example", crawlPart: "unread" });
    const hangup = (t, usd) => rl.recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer, tx: t, priceUsd: usd, httpStatus: 499, hangupReason: "client gone" });
    const owedOf = async (t) => Math.round((await pgRows("(evidence = $1 OR evidence LIKE $2) AND status = 'owed'", [t, `${t}#%`])).reduce((x, r) => x + Number(r.price_usd), 0) * 1e6) / 1e6;
    for (const [label, order, t] of [["unread, then hang-up", [unread, hangup], "0x" + "d1".repeat(32)], ["hang-up, then unread", [hangup, unread], "0x" + "d2".repeat(32)]]) {
      for (const f of order) ok((await f(t, f === unread ? 0.8 : 1)) === true, `crawl split (${label}): ${f === unread ? "the unread pages" : "the hang-up debt"} book`);
      const un = (await pgRows("evidence = $1", [`${t}#unread`]))[0], bs = (await pgRows("evidence = $1", [t]))[0];
      ok(Number(un?.price_usd) === 0.8 && Number(bs?.price_usd) === 0.2 && (await owedOf(t)) === 1, `crawl split (${label}): $0.80 under #unread, $0.20 under the transaction (${JSON.stringify([un?.price_usd, bs?.price_usd, bs?.status])})`);
      ok((await rl.voidOwedOnResend(t, RESEND_SERVED_NOTE)) === true && (await owedOf(t)) === 0.8, `crawl split (${label}): the resend voids only the served part; $0.80 stays owed (${await owedOf(t)})`);
      ok((await unread(t, 0.5)) === false && (await hangup(t, 1)) === false && (await owedOf(t)) === 0.8, `crawl split (${label}): a second booking of either changes nothing`);
    }
    const d = "0x" + "d3".repeat(32);
    ok((await unread(d, 0.3)) === true && (await rl.voidOwedOnResend(d, RESEND_SERVED_NOTE)) === false && (await owedOf(d)) === 0.3, "crawl split: a resend of a delivered crawl voids nothing");
    ok((await pgRows("evidence LIKE $1", [`${d}#%`])).length === 1, "crawl split: one unread row a settlement");
  }
  ok((await rl.recordRefundOwed({ slug: "x", network: "tempo", payer: "0xAbCd000000000000000000000000000000000003", priceUsd: 0.01, tx: "0xpush1", httpStatus: 400, wire: "mpp-tempo", note: "push unclaimed: input refused" })) === true, "a push debt is booked");
  ok((await rl.promoteOwedToHangup("0xpush1", { from: "push unclaimed: input refused", hangupReason: "no ticket", append: "claimed on retry, then disconnected" })) === true, "promoted to a disconnect debt");
  ok(rl.refundByEvidence("0xpush1")?.httpStatus === 499 && rl.refundByEvidence("0xpush1")?.hangupReason === "no ticket" && rl.refundByEvidence("0xpush1")?.note.endsWith("then disconnected"), "the mirror shows the promoted row");
  ok((await rl.promoteOwedToHangup("0xpush1", { from: "push unclaimed: input refused", hangupReason: "no ticket", append: "x" })) === false, "a second promotion finds no row with the old note");
  ok(rl.refundsForPayer("0xabcd000000000000000000000000000000000009").length === 1 && rl.refundsForPayer("mixedcaseaddress").length === 0, "payer lookups: EVM case-folded, every other rail exact");
  ok(rl.refundsCreatedBetween(0, Date.now() + 1).every((r) => !("payer" in r)), "refundsCreatedBetween never carries the payer");

  // ---- another container's write arrives on refresh ---------------------------
  await sdb.stateQuery(`UPDATE ${T} SET note = 'edited elsewhere', updated_at = ((extract(epoch from clock_timestamp()) * 1000)::bigint) WHERE evidence = 'ALGO-file3'`);
  ok(rl.refundByEvidence("ALGO-file3")?.note === null, "before a refresh the mirror still shows the old row");
  await rl.refundLedgerRefresh();
  ok(rl.refundByEvidence("ALGO-file3")?.note === "edited elsewhere", "after a refresh the mirror shows another container's write");

  // ---- (1b) a second boot does not re-import ----------------------------------
  await sdb.stateQuery(`DELETE FROM ${T} WHERE evidence = 'ALGO-file3'`); // only a test deletes; the file still holds the row
  const childSrc = `
    const rl = await import(${JSON.stringify(join(ROOT, "src/refund-ledger.js"))});
    const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
    await rl.refundLedgerReady();
    const rows = rl.listRefunds({ status: "all" }).map((r) => [r.id, r.evidence, r.status, r.note]);
    console.log(JSON.stringify({ rows, totals: rl.refundTotals(), alarm: rl.refundAlarmStatus().status }));
    await sdb.closeStateDb();
  `;
  const out = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", childSrc], { env: { ...process.env }, cwd: ROOT, encoding: "utf8" }));
  const ev = out.rows.map((r) => r[1]);
  ok(ev.filter((e) => e === "ALGO-file3").length === 1 && (await pgRows("evidence = $1", ["ALGO-file3"])).length === 1, "a debt missing from the table is restored from the file at the next boot (insert-if-absent by evidence), once");
  ok(ev.includes("0xnew1") && out.rows.find((r) => r[1] === "0xnew1")[2] === "paid", "the second boot reads the table's current state, not the file");
  ok(out.rows.find((r) => r[1] === "0xpush1")[3].endsWith("then disconnected"), "the second boot sees the note rewrite");
  ok(["ok", "owed", "aging"].includes(out.alarm), `the second boot's alarm reads from a loaded mirror (${out.alarm})`);

  // ---- roll-forward after a rollback -----------------------------------------
  const boot = () => childJson(execFileSync(process.execPath, ["--input-type=module", "-e", childSrc], { env: { ...process.env }, cwd: ROOT, encoding: "utf8" }));
  // (a) an ordinary write-through: the file sits within the grace of the table's newest row, so a file edit is not applied.
  ok((await rl.recordRefundOwed({ slug: "r", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000004", priceUsd: 0.005, tx: "0xroll1", httpStatus: 500 })) === true, "a debt booked by the database build (written through to the file)");
  { const f = new Database(FILE); f.prepare("UPDATE refunds SET note = 'file edit within grace' WHERE evidence = '0xroll1'").run(); f.close(); }
  boot();
  ok((await pgRows("evidence = $1", ["0xroll1"]))[0].note === null, "a file written within the grace is not rolled forward (write-through, not a rollback)");
  // (b) the file-only build ran alone: it marked a row paid, booked a new debt, and the file is past the grace.
  {
    const f = new Database(FILE);
    f.prepare("UPDATE refunds SET status = 'paid', paidTx = '0xrolledtx', note = 'paid while rolled back', resolvedAt = ? WHERE evidence = '0xroll1'").run(Date.now());
    f.prepare("INSERT INTO refunds (evidence, slug, network, payer, priceUsd, httpStatus, synthetic, status, createdAt) VALUES ('0xfileonly', 'h', 'eip155:8453', '0xAbCd000000000000000000000000000000000005', 0.006, 500, 0, 'owed', ?)").run(Date.now());
    f.close();
    const future = new Date(Date.now() + 10 * 60_000);
    utimesSync(FILE, future, future);
  }
  const rolled = boot();
  const paidRow = (await pgRows("evidence = $1", ["0xroll1"]))[0];
  ok(paidRow?.status === "paid" && paidRow?.paid_tx === "0xrolledtx" && paidRow?.note === "paid while rolled back", "a refund marked paid in the file is paid in the database after the next boot");
  ok((await pgRows("evidence = $1", ["0xfileonly"]))[0]?.status === "owed", "a debt booked in the file alone is in the database");
  ok(rolled.rows.some((r) => r[1] === "0xfileonly") && rolled.rows.find((r) => r[1] === "0xroll1")[2] === "paid", "the booting instance reads the rolled-forward rows");
  ok(rolled.rows.some((r) => r[1] === "ALGO-file3"), "the file wins per row: a row the file still holds is back in the table");
  ok((await rl.recordRefundOwed({ slug: "h", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000006", priceUsd: 0.001, tx: "0xafterroll", httpStatus: 500 })) === true && Number(rl.refundByEvidence("0xafterroll").id) > Number((await pgRows("evidence = $1", ["0xfileonly"]))[0].id), "the id sequence continues past the rolled-forward rows");

  // ---- M10: a stale or foreign file never moves a row backwards -----------------
  {
    ok((await rl.recordRefundOwed({ slug: "m10", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000007", priceUsd: 0.002, tx: "0xm10", httpStatus: 500 })) === true, "M10: a debt is booked");
    const mid = Number(rl.refundByEvidence("0xm10").id);
    ok((await rl.claimRefundForSend(mid, "run")) === true && (await rl.markRefundPaid(mid, "0xm10paid", "sent")) === true, "M10: and paid");
    // The file still says owed (a foreign writer, or a copy from before the payment) and is stamped far in the future.
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET status = 'owed', paidTx = NULL, note = 'stale', resolvedAt = NULL WHERE evidence = '0xm10'").run(); f.close(); }
    const future = new Date(Date.now() + 30 * 60_000);
    utimesSync(FILE, future, future);
    boot();
    const r = (await pgRows("evidence = $1", ["0xm10"]))[0];
    ok(r.status === "paid" && r.paid_tx === "0xm10paid", `M10: a file row behind the table never reverts paid to owed (${r.status}, ${r.paid_tx})`);
    // An owed row written in the table after the file: the file's note is not applied.
    ok((await rl.recordRefundOwed({ slug: "m10b", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000007", priceUsd: 0.002, tx: "0xm10b", httpStatus: 500 })) === true, "M10: a second debt");
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET note = 'old file note' WHERE evidence = '0xm10b'").run(); f.close(); }
    const past = new Date(Date.now() - 30 * 60_000);
    utimesSync(FILE, past, past);
    boot();
    ok((await pgRows("evidence = $1", ["0xm10b"]))[0].note === null, "M10: a table row written after the file is never overwritten by it");
    // Further along in the file, but the table row was written after the file: not applied.
    ok((await rl.recordRefundOwed({ slug: "m10c", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000007", priceUsd: 0.002, tx: "0xm10c", httpStatus: 500 })) === true, "M10: a third debt");
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET status = 'paid', paidTx = '0xforeign' WHERE evidence = '0xm10c'").run(); f.close(); }
    for (const f of [FILE, `${FILE}-wal`]) { try { utimesSync(f, past, past); } catch { /* no wal */ } }
    boot();
    ok((await pgRows("evidence = $1", ["0xm10c"]))[0].status === "owed", "M10: a file older than the table row never moves it, even forward");
  }

  // ---- M5: a cutover-window row from the file-only build, its id already taken ----
  {
    const maxId = Number((await sdb.stateQuery(`SELECT MAX(id) AS m FROM ${T}`)).rows[0].m);
    { const f = new Database(FILE); f.prepare("INSERT INTO refunds (id, evidence, slug, network, payer, priceUsd, httpStatus, synthetic, status, createdAt) VALUES (?, '0xcutover', 'c', 'eip155:8453', '0xAbCd000000000000000000000000000000000008', 0.003, 500, 0, 'owed', ?)").run(maxId + 1000, Date.now());
      f.prepare("UPDATE refunds SET id = ? WHERE evidence = '0xcutover'").run(Number(rl.refundByEvidence("0xm10").id) + 5000); f.close(); }
    // The file row's id collides with nothing now; make it collide with a live table row instead.
    { const f = new Database(FILE); const live = Number(rl.refundByEvidence("0xm10b").id); f.prepare("DELETE FROM refunds WHERE id = ?").run(live); f.prepare("UPDATE refunds SET id = ? WHERE evidence = '0xcutover'").run(live); f.close(); }
    const past = new Date(Date.now() - 30 * 60_000);
    utimesSync(FILE, past, past); // older than the table's newest row: the mtime gate alone would skip it
    boot();
    const rows = await pgRows("evidence = $1", ["0xcutover"]);
    ok(rows.length === 1 && rows[0].status === "owed", "M5: a debt written to the file by the old build is in the table after the next boot, even under a colliding id and an old mtime");
    boot();
    ok((await pgRows("evidence = $1", ["0xcutover"])).length === 1, "M5: a second boot inserts it no second time");
  }

  // ---- a stale file stamped in the future never undoes a newer table row ------
  // Judged per row: the file's mtime can run ahead of the database clock (a
  // container clock, a copied file), so it alone never lets a stale row win.
  {
    const PAY = "0xAbCd00000000000000000000000000000000000b";
    // (a) a held hang-up the table wrote since the file last saw the row
    ok((await rl.recordRefundOwed({ slug: "hold", network: "eip155:8453", payer: PAY, priceUsd: 0.01, tx: "0xr6hold", httpStatus: 400, note: "push unclaimed: input refused" })) === true, "r6: a debt (written through)");
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET httpStatus = 502, note = 'stale copy' WHERE evidence = '0xr6hold'").run(); f.close(); }
    await sdb.stateQuery(`UPDATE ${T} SET http_status = 499, hangup_reason = 'payer budget', updated_at = updated_at + 5 WHERE evidence = '0xr6hold'`); // another container, not written through here
    // (b) a released row: the file still says sending (a copy from before the release)
    ok((await rl.recordRefundOwed({ slug: "rel", network: "eip155:8453", payer: PAY, priceUsd: 0.01, tx: "0xr6rel", httpStatus: 500 })) === true, "r6: a second debt");
    const relId = Number(rl.refundByEvidence("0xr6rel").id);
    const claimedAt = Date.now();
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET status = 'sending', claimedAt = ? WHERE evidence = '0xr6rel'").run(claimedAt - 60_000); f.close(); }
    await sdb.stateQuery(`UPDATE ${T} SET note = 'released by a human', updated_at = updated_at + 5 WHERE id = $1`, [relId]); // released elsewhere since that claim
    // (c) a same-stage change the file-only build made to a row nothing else touched: applied
    ok((await rl.recordRefundOwed({ slug: "promo", network: "tempo", payer: PAY, priceUsd: 0.01, tx: "0xr6promo", httpStatus: 400, note: "push unclaimed: input refused" })) === true, "r6: a third debt");
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET httpStatus = 499, hangupReason = 'ip budget', note = 'push unclaimed: input refused; claimed on retry, then disconnected' WHERE evidence = '0xr6promo'").run(); f.close(); }
    // (d) a claim the file-only build made after the table's last write: applied
    ok((await rl.recordRefundOwed({ slug: "claim", network: "eip155:8453", payer: PAY, priceUsd: 0.01, tx: "0xr6claim", httpStatus: 500 })) === true, "r6: a fourth debt");
    await sdb.stateQuery(`UPDATE ${T} SET note = 'touched elsewhere', updated_at = updated_at + 5 WHERE evidence = '0xr6claim'`);
    { const f = new Database(FILE); f.prepare("UPDATE refunds SET status = 'sending', note = 'touched elsewhere', claimedAt = ? WHERE evidence = '0xr6claim'").run(Date.now() + 1000); f.close(); }
    const future = new Date(Date.now() + 3600_000); // an hour ahead of the database
    for (const f of [FILE, `${FILE}-wal`]) { try { utimesSync(f, future, future); } catch { /* no wal */ } }
    boot();
    const hold = (await pgRows("evidence = $1", ["0xr6hold"]))[0];
    ok(Number(hold.http_status) === 499 && hold.hangup_reason === "payer budget" && hold.note === "push unclaimed: input refused", `r6 same stage: a stale file leaves the table's held hang-up alone (${hold.http_status}, ${hold.hangup_reason})`);
    const rel = (await pgRows("evidence = $1", ["0xr6rel"]))[0];
    ok(rel.status === "owed", `r6 forward: a stale 'sending' claimed before the table's last write never sends a released row again (${rel.status})`);
    const promo = (await pgRows("evidence = $1", ["0xr6promo"]))[0];
    ok(Number(promo.http_status) === 499 && promo.hangup_reason === "ip budget", `r6: a change made in the file alone, to a row the table has not written since, still rolls forward (${promo.http_status}, ${promo.hangup_reason})`);
    const cl = (await pgRows("evidence = $1", ["0xr6claim"]))[0];
    ok(cl.status === "sending", `r6: a claim the file made after the table's last write rolls forward (${cl.status})`);
  }

  // ---- WS-H H3: the id sequence never moves backwards --------------------------
  {
    const seq = (await sdb.stateQuery("SELECT pg_get_serial_sequence($1, 'id') AS s", [T])).rows[0].s;
    const before = Number((await sdb.stateQuery("SELECT nextval($1::regclass) AS v", [seq])).rows[0].v); // an insert that took an id and has not committed
    const { syncIdSequence } = await import("../src/ledger-mirror.js");
    await sdb.stateQuery(`DELETE FROM ${T} WHERE id = (SELECT MAX(id) FROM ${T})`);
    await syncIdSequence(sdb.stateQuery, T);
    const next = Number((await sdb.stateQuery("SELECT nextval($1::regclass) AS v", [seq])).rows[0].v);
    ok(next > before, `syncIdSequence never moves the sequence back under an id already taken (${before} then ${next})`);
  }

  // ---- a5 / a18: renote and restate change an OWED row whose note matches only ----
  {
    ok((await rl.recordRefundOwed({ slug: "rn", network: "tempo", payer: "0xAbCd00000000000000000000000000000000000a", priceUsd: 0.01, tx: "0xrn", httpStatus: 400, wire: "mpp-tempo", note: "push unclaimed: input refused" })) === true, "a5: a push debt");
    ok((await rl.renoteOwedRefund("0xrn", "some other note", "x")) === false && (await pgRows("evidence = $1", ["0xrn"]))[0].note === "push unclaimed: input refused", "a5: renote with a non-matching note changes nothing");
    ok((await rl.restateOwedAsHandlerFailure("0xrn", { from: "some other note", httpStatus: 502, append: "y" })) === false && Number((await pgRows("evidence = $1", ["0xrn"]))[0].http_status) === 400, "a18: restate with a non-matching note changes nothing");
    const rid = Number(rl.refundByEvidence("0xrn").id);
    ok((await rl.claimRefundForSend(rid, "push unclaimed: input refused")) === true, "a5: the row is claimed (sending), note unchanged");
    ok((await rl.renoteOwedRefund("0xrn", "push unclaimed: input refused", "x")) === false && (await pgRows("evidence = $1", ["0xrn"]))[0].note === "push unclaimed: input refused", "a5: renote never touches a sending row");
    ok((await rl.restateOwedAsHandlerFailure("0xrn", { from: "push unclaimed: input refused", httpStatus: 502, append: "y" })) === false && (await pgRows("evidence = $1", ["0xrn"]))[0].status === "sending", "a18: restate never touches a sending row");
    ok((await rl.recordRefundOwed({ slug: "rn2", network: "tempo", payer: "0xAbCd00000000000000000000000000000000000a", priceUsd: 0.01, tx: "0xrn2", httpStatus: 400, note: "push unclaimed: input refused" })) === true
      && (await rl.renoteOwedRefund("0xrn2", "push unclaimed: input refused", "renoted")) === true && (await pgRows("evidence = $1", ["0xrn2"]))[0].note === "renoted", "a5: control: a matching owed row is renoted");
    ok((await rl.restateOwedAsHandlerFailure("0xrn2", { from: "renoted", httpStatus: 502, append: "y" })) === true && Number((await pgRows("evidence = $1", ["0xrn2"]))[0].http_status) === 502, "a18: control: a matching owed row is restated");
  }

  // ---- e4: refundLedgerFlush resolves only once a queued write is in Postgres ----
  {
    rl.recordRefundOwed({ slug: "fl", network: "eip155:8453", payer: "0xAbCd00000000000000000000000000000000000b", priceUsd: 0.001, tx: "0xflush", httpStatus: 500 }); // not awaited
    await rl.refundLedgerFlush();
    ok((await pgRows("evidence = $1", ["0xflush"])).length === 1, "e4: a queued debt is in Postgres when the flush resolves");
  }

  // ---- H13: a NUL in a note never stops the ledger ------------------------------
  {
    ok((await rl.recordRefundOwed({ slug: "nul", network: "eip155:8453", payer: "0xAbCd00000000000000000000000000000000000c", priceUsd: 0.001, tx: "0xnul", httpStatus: 500, note: "bad\u0000note" })) === true, "H13: a debt whose note carries a NUL is recorded");
    ok((await pgRows("evidence = $1", ["0xnul"]))[0]?.note === "badnote", "H13: stored with the NUL stripped");
    { const f = new Database(FILE); f.prepare("INSERT INTO refunds (evidence, slug, network, payer, priceUsd, httpStatus, synthetic, status, note, createdAt) VALUES ('0xnulfile', 'n', 'eip155:8453', '0xAbCd00000000000000000000000000000000000c', 0.001, 500, 0, 'owed', ?, ?)").run("file\u0000note", Date.now()); f.close(); }
    const out2 = boot();
    ok(out2.rows.some((r) => r[1] === "0xnulfile") && (await pgRows("evidence = $1", ["0xnulfile"]))[0]?.note === "filenote", "H13: a file row with a NUL is imported and the ledger still loads");
  }

  // ---- M2: an import burst is not pulled again on every refresh -----------------
  {
    const vals = [];
    for (let i = 0; i < 2000; i++) vals.push(`('0xbulk${i}', 'b', 'eip155:8453', 0, ${Date.now()})`);
    await sdb.stateQuery(`INSERT INTO ${T} (evidence, slug, network, price_usd, created_at) VALUES ${vals.join(",")}`);
    // Refreshes spaced as the timer spaces them (REFRESH_MS > the margin).
    const gap = () => new Promise((r) => setTimeout(r, Number(process.env.LEDGER_MIRROR_MARGIN_MS) + 300));
    await gap();
    const first = await rl.refundLedgerRefresh();
    await gap();
    const second = await rl.refundLedgerRefresh();
    ok(first >= 2000 && second === 0, `M2: the burst is pulled once, and the next refresh pulls nothing (${first}, ${second})`);
  }

  // ---- the test seam empties both -------------------------------------------
  await rl.__resetRefunds();
  ok(rl.listRefunds({ status: "all" }).length === 0 && (await pgRows()).length === 0, "__resetRefunds empties the table and the mirror");
  // A void mark (refund_marks) blocks the claim even while the row still reads
  // owed: the moment between voidOwedOnClaim's mark and its row update, or a
  // row another container has not voided yet.
  {
    ok((await rl.recordRefundOwed({ slug: "hash", network: "tempo", payer: "0x" + "ab".repeat(20), priceUsd: 0.01, tx: "0xmarkedvoid", httpStatus: 400, wire: "mpp-tempo" })) === true, "setup: an owed Tempo push debt");
    const vid = Number(rl.refundByEvidence("0xmarkedvoid").id);
    await sdb.stateQuery(`INSERT INTO ${T.replace(/\.refunds$/, ".refund_marks")} (evidence, state, at) VALUES ($1, 'void', $2) ON CONFLICT (evidence) DO UPDATE SET state = 'void'`, ["0xmarkedvoid", Date.now()]);
    ok((await pgRows("id = $1", [vid]))[0].status === "owed", "setup: the row still reads owed under a void mark");
    ok((await rl.claimRefundForSend(vid, "refund-run")) === false, "a row whose evidence is marked void cannot be claimed for sending");
    ok((await pgRows("id = $1", [vid]))[0].status === "owed", "and the claim changed nothing");
    ok((await rl.recordRefundOwed({ slug: "hash", network: "tempo", payer: "0x" + "cd".repeat(20), priceUsd: 0.01, tx: "0xunmarked", httpStatus: 400, wire: "mpp-tempo" })) === true && (await rl.claimRefundForSend(Number(rl.refundByEvidence("0xunmarked").id), "refund-run")) === true, "control: an owed row with no void mark is claimed");
  }
  // Remit (unclaimed property): an owed row past dormancy, in the table and the mirror; never one under it, never twice.
  {
    ok((await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0x" + "ef".repeat(20), priceUsd: 0.01, tx: "0xtoremit", httpStatus: 502 })) === true, "setup: an owed debt to remit");
    const rid = Number(rl.refundByEvidence("0xtoremit").id);
    const later = Date.now() + 3 * 366 * 86_400_000;
    ok((await rl.markRefundRemitted(rid, "NC-1", "filed", Date.now())) === false && (await pgRows("id = $1", [rid]))[0].status === "owed", "remit refuses a row under the dormancy period");
    ok((await rl.refundRowUpdate({ id: rid, action: "remit", note: "filed" })) === "invalid", "remit without a report reference is invalid");
    ok((await rl.markRefundRemitted(rid, "NC-1", "filed", later)) === true, "remit moves the owed row");
    const pr = (await pgRows("id = $1", [rid]))[0];
    ok(pr.status === "remitted" && /report NC-1: filed/.test(pr.note) && rl.refundByEvidence("0xtoremit").status === "remitted", "the table and the mirror read remitted, with the reference");
    ok((await rl.markRefundRemitted(rid, "NC-2", "again", later)) === false && (await rl.claimRefundForSend(rid, "refund-run")) === false, "a remitted row never moves again");
  }
  // ---- one payment, one row: an EVM hash in another case is the same debt ----
  // A row in Postgres the mirror has not pulled yet (another container's, or
  // one written before this process's mirror loaded) is matched by the write
  // itself, so a second spelling of its hash books nothing.
  {
    const legacy = `0x${"C0FfEe12".repeat(8)}`, lc = legacy.toLowerCase();
    const payer = "0x" + "ef".repeat(20);
    await sdb.stateQuery(`INSERT INTO ${T} (evidence, slug, network, payer, price_usd, http_status, created_at, note) VALUES ($1, 'hash', 'eip155:8453', $2, 0.01, 502, $3, 'n1')`, [legacy, payer, Date.now()]);
    ok(!rl.refundByEvidence(lc), "setup: the mirror has not pulled the mixed-case row");
    ok((await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer, priceUsd: 0.01, tx: lc, httpStatus: 502 })) === false, "a debt for the lowercase spelling of a row only Postgres holds is a duplicate");
    ok((await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer, priceUsd: 0.01, tx: legacy.toUpperCase().replace(/^0X/, "0x"), httpStatus: 502 })) === false, "and so is the capital spelling");
    ok((await pgRows("lower(evidence) = $1", [lc])).length === 1, "Postgres holds one row for the payment");
    ok((await rl.renoteOwedRefund(lc, "n1", "n2")) === true && (await pgRows("evidence = $1", [legacy]))[0].note === "n2", "an owed-row change under another spelling reaches the Postgres row");
    ok((await rl.recordRefundOwed({ slug: "hash", network: "eip155:8453", payer, priceUsd: 0.01, tx: `0x${"AbCdEf01".repeat(8)}`, httpStatus: 502 })) === true && (await pgRows("evidence = $1", [`0x${"abcdef01".repeat(8)}`])).length === 1, "a new EVM hash is written in lowercase");
    // An owed-row change whose row only Postgres holds yet reaches it too.
    const legacy2 = `0x${"BaDc0DeD".repeat(8)}`;
    await sdb.stateQuery(`INSERT INTO ${T} (evidence, slug, network, payer, price_usd, http_status, created_at, note) VALUES ($1, 'hash', 'eip155:8453', $2, 0.01, 502, $3, 'm1')`, [legacy2, payer, Date.now()]);
    ok(!rl.refundByEvidence(legacy2.toLowerCase()), "setup: the mirror has not pulled the second mixed-case row");
    ok((await rl.renoteOwedRefund(legacy2.toLowerCase(), "m1", "m2")) === true && (await pgRows("evidence = $1", [legacy2]))[0].note === "m2", "an owed-row change for a row only Postgres holds reaches it under another spelling");
    const sol = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
    ok((await rl.recordRefundOwed({ slug: "hash", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: "SoLPaYeR", priceUsd: 0.01, tx: sol, httpStatus: 502 })) === true && (await pgRows("evidence = $1", [sol])).length === 1, "a Solana signature is stored exactly as given");
  }

  // ---- a store that refuses a write is told apart from a state conflict ---------
  // The operator update route answers 503 on "store_failed" and 409 only on
  // "conflict"; a booking that did not land is "failed", never "exists". The
  // refusal is the database's own (a trigger raising disk_full), and the debt
  // it refused waits in the dead-letter and lands once the store takes writes.
  {
    const S = sdb.stateDbSchema();
    await sdb.stateQuery(`CREATE FUNCTION ${S}.refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'store refused the write' USING ERRCODE = '53100'; END $$`);
    ok((await rl.recordRefundOwed({ slug: "sf", network: "eip155:8453", payer: "0x" + "a1".repeat(20), priceUsd: 0.01, tx: "0xstorefail1", httpStatus: 502 })) === true, "setup: an owed row");
    const sid = Number(rl.refundByEvidence("0xstorefail1").id);
    await sdb.stateQuery(`CREATE TRIGGER refuse_update BEFORE UPDATE ON ${T} FOR EACH ROW WHEN (OLD.id = ${sid}) EXECUTE FUNCTION ${S}.refuse_write()`);
    ok((await rl.refundRowUpdate({ id: sid, action: "claim", note: "refund-run" })) === "store_failed", "a claim the store refuses reads store_failed (the route's 503), not a conflict");
    ok((await rl.refundRowUpdate({ id: sid, action: "paid", tx: "0x" + "ab".repeat(32) })) === "store_failed" && (await rl.refundRowUpdate({ id: sid, action: "void", note: "n" })) === "store_failed", "so do a paid and a void it refuses");
    ok((await rl.claimRefundForSend(sid, "refund-run")) === false, "the boolean export still reads false for it");
    ok((await rl.refundRowUpdate({ id: 987654, action: "claim" })) === "conflict" && (await rl.refundRowUpdate({ id: sid, action: "paid" })) === "invalid", "control: a missing row is a conflict, a paid with no tx invalid");
    await sdb.stateQuery(`DROP TRIGGER refuse_update ON ${T}`);
    ok((await rl.refundRowUpdate({ id: sid, action: "claim", note: "refund-run" })) === "updated" && (await rl.refundRowUpdate({ id: sid, action: "claim", note: "again" })) === "conflict", "control: once the store takes writes, the claim lands and a second one is a conflict");

    await sdb.stateQuery(`CREATE TRIGGER refuse_insert BEFORE INSERT ON ${T} FOR EACH ROW WHEN (NEW.evidence = '0xstorefail2') EXECUTE FUNCTION ${S}.refuse_write()`);
    const debt = { slug: "sf", network: "eip155:8453", payer: "0x" + "a2".repeat(20), priceUsd: 0.01, tx: "0xstorefail2", httpStatus: 502 };
    ok((await rl.recordRefundOwedVerdict(debt)) === "failed", "a debt the store refuses reads failed, never exists");
    ok((await pgRows("evidence = $1", ["0xstorefail2"])).length === 0 && rl.refundDeadLetterCount() >= 1, "it is not in the table, and it waits in the dead-letter");
    await sdb.stateQuery(`DROP TRIGGER refuse_insert ON ${T}`);
    await rl.refundLedgerRefresh();
    ok((await pgRows("evidence = $1", ["0xstorefail2"])).length === 1, "once the store takes writes, the replay lands it");
    ok((await rl.recordRefundOwedVerdict(debt)) === "exists" && (await rl.recordRefundOwedVerdict({ ...debt, tx: "0xstorefail3" })) === "minted", "control: the same debt again is exists, a new one minted");

    // The large crawl's lost-answer debt whose write the store refuses lands
    // by the live rule on replay (one row, raised, never lowered or doubled),
    // in either order with the unread pages' debt.
    const crawlBase = { slug: "site-crawl-large", network: "eip155:8453", payer: "0x" + "a3".repeat(20) };
    const unreadDebt = (tx) => ({ ...crawlBase, tx, priceUsd: 0.14, httpStatus: 200, note: "site-crawl-large-unread: 30 of 100 pages requested at https://a.example" });
    const lostDebt = (tx) => ({ ...crawlBase, tx, priceUsd: 0.2, httpStatus: 500 });
    const refuseLost = async (tx) => {
      for (const ev of ["INSERT", "UPDATE"]) await sdb.stateQuery(`CREATE TRIGGER refuse_lost_${ev.toLowerCase()} BEFORE ${ev} ON ${T} FOR EACH ROW WHEN (NEW.evidence = '${tx}' AND NEW.http_status = 500) EXECUTE FUNCTION ${S}.refuse_write()`);
    };
    const allowLost = async () => { for (const ev of ["insert", "update"]) await sdb.stateQuery(`DROP TRIGGER refuse_lost_${ev} ON ${T}`); };
    {
      // Order A: the unread pages land, then the loss is refused and replayed.
      const tx = "0x" + "f1".repeat(32);
      ok((await rl.recordRefundOwedVerdict(unreadDebt(tx))) === "minted", "crawl replay A: the unread pages land");
      await refuseLost(tx);
      ok((await rl.recordRefundOwedVerdict(lostDebt(tx))) === "failed", "crawl replay A: the lost answer's debt is refused and waits");
      ok(Number((await pgRows("evidence = $1", [tx]))[0].price_usd) === 0.14, "crawl replay A: the row still reads the unread pages");
      await allowLost();
      await rl.refundLedgerRefresh();
      const rows = await pgRows("evidence = $1", [tx]);
      ok(rows.length === 1 && Number(rows[0].price_usd) === 0.2 && Number(rows[0].http_status) === 500, `crawl replay A: the replay raises the one row to the whole charge (${JSON.stringify(rows.map((r) => r.price_usd))})`);
    }
    {
      // Order B: the loss is refused first, the unread pages arrive while it waits.
      const tx = "0x" + "f2".repeat(32);
      await refuseLost(tx);
      ok((await rl.recordRefundOwedVerdict(lostDebt(tx))) === "failed", "crawl replay B: the lost answer's debt is refused first");
      await rl.recordRefundOwedVerdict(unreadDebt(tx));
      await allowLost();
      await rl.refundLedgerRefresh();
      await rl.recordRefundOwedVerdict(unreadDebt(tx));
      await rl.refundLedgerRefresh();
      const rows = await pgRows("evidence = $1 OR evidence LIKE $2", [tx, `${tx}#%`]);
      ok(rows.length === 1 && Number(rows[0].price_usd) === 0.2, `crawl replay B: one row at the whole charge, never lowered or doubled (${JSON.stringify(rows.map((r) => [r.evidence.slice(-12), r.price_usd]))})`);
    }
    {
      // The unread pages keyed apart, the loss refused and replayed after them:
      // the replay books the rest under the transaction, once, whatever the order.
      for (const [label, tx, unreadFirst] of [["C", "0x" + "f3".repeat(32), true], ["D", "0x" + "f4".repeat(32), false]]) {
        const split = { ...unreadDebt(tx), crawlPart: "unread" };
        if (unreadFirst) ok((await rl.recordRefundOwedVerdict(split)) === "minted", `crawl replay ${label}: the unread pages land under #unread`);
        await refuseLost(tx);
        ok((await rl.recordRefundOwedVerdict(lostDebt(tx))) === "failed", `crawl replay ${label}: the lost answer's debt is refused and waits`);
        // Sent while the loss waits (a write behind a refused one may wait with it).
        if (!unreadFirst) await rl.recordRefundOwedVerdict(split);
        await allowLost();
        await rl.refundLedgerRefresh();
        await rl.refundLedgerRefresh();
        const rows = await pgRows("evidence = $1 OR evidence LIKE $2", [tx, `${tx}#%`]);
        const sum = Math.round(rows.filter((r) => r.status === "owed").reduce((x, r) => x + Number(r.price_usd), 0) * 1e6) / 1e6;
        ok(rows.length === 2 && sum === 0.2 && Number(rows.find((r) => r.evidence === `${tx}#unread`)?.price_usd) === 0.14, `crawl replay ${label}: the unread row and the rest, the whole charge in all, never doubled (${JSON.stringify(rows.map((r) => [r.evidence.slice(-8), r.price_usd, r.status]))})`);
      }
    }
    ok(rl.refundDeadLetterCount() === 0, "crawl replay: nothing is left waiting");
  }

  // ---- a38: the key lookup a write runs is planned on the lower(evidence) index ----
  // Without statistics for the expression (a new index, a table not yet
  // analyzed), ORDER BY id LIMIT 1 on the bare filter walks the primary key
  // in id order: the whole table for a new key. The probe table has the
  // ledger's shape, 50,000 rows, and autovacuum off, so it is never analyzed.
  {
    const S = sdb.stateDbSchema();
    const P = `${S}.refunds_plan_probe`;
    await sdb.stateQuery(`CREATE TABLE ${P} (LIKE ${T} INCLUDING DEFAULTS INCLUDING INDEXES) WITH (autovacuum_enabled = false)`);
    await sdb.stateQuery(`INSERT INTO ${P} (id, evidence, slug, network, price_usd, created_at) SELECT g, '0x' || lpad(to_hex(g), 64, '0'), 'p', 'eip155:8453', 0, 0 FROM generate_series(1, 50000) g`);
    const idx = (await sdb.stateQuery("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'refunds_plan_probe'", [S])).rows;
    const lcIndex = idx.find((r) => /lower\(evidence\)/.test(r.indexdef))?.indexname;
    const pkey = idx.find((r) => /PRIMARY KEY|\(id\)$/.test(r.indexdef) && /UNIQUE/.test(r.indexdef) && /\(id\)/.test(r.indexdef))?.indexname;
    ok(!!lcIndex && !!pkey, `setup: the probe has the lower(evidence) index and the primary key (${lcIndex}, ${pkey})`);
    const plan = async (sql) => JSON.stringify((await sdb.stateQuery(`EXPLAIN (FORMAT JSON) ${sql}`, ["0x" + "f".repeat(64)])).rows[0]);
    const before = await plan(`SELECT evidence FROM ${P} WHERE lower(evidence) = $1 ORDER BY id ASC LIMIT 1`);
    ok(before.includes(`"Index Name":"${pkey}"`), "control: the bare filter with ORDER BY id LIMIT 1 walks the primary key on an unanalyzed table");
    const sql = rl.__evidenceKeySql();
    ok(sql.includes(`${T} `), "the seam is the statement the write runs, on the ledger table");
    const after = await plan(sql.replace(`${T} `, `${P} `));
    ok(after.includes(`"Index Name":"${lcIndex}"`) && !after.includes(`"Index Name":"${pkey}"`), `the write's lookup uses the lower(evidence) index, never the primary key walk (${after.match(/"Index Name":"[^"]+"/g)?.join(", ")})`);
    await sdb.stateQuery(`DROP TABLE ${P}`);
  }
  // ---- a served claim's void row owed again at the part not delivered --------
  // (owePartOfVoid: a push transfer whose served answer was a stream this
  // server's time limit cut; the transfer's evidence already holds the row).
  {
    const ev = "0x" + "c7".repeat(32);
    ok((await rl.recordRefundOwed({ slug: "v1-chat", network: "tempo", payer: "0x5555555555555555555555555555555555555555", priceUsd: 0.05, tx: ev, httpStatus: 400, wire: "mpp-tempo" })) === true, "owe-part setup: a push debt is booked");
    ok((await rl.voidOwedOnClaim(ev, "held; served")) === true, "owe-part setup: and voided by a served claim");
    ok((await rl.owePartOfVoid(ev, { from: "reviewed", priceUsd: 0.03, note: "cut" })) === false && rl.refundByEvidence(ev)?.status === "void", "CONTROL: a void row whose note is not the served claim's is left as it is");
    ok((await rl.owePartOfVoid(ev.toUpperCase().replace("0X", "0x"), { from: "held; served", priceUsd: 0.03, note: "stream cut: the part not delivered" })) === true, "the part not delivered is owed on that row (any spelling of the hash)");
    const [r] = await pgRows("evidence = $1", [ev]);
    ok(r && r.status === "owed" && Number(r.price_usd) === 0.03 && Number(r.http_status) === 200 && r.note === "stream cut: the part not delivered" && rl.refundByEvidence(ev)?.status === "owed", `the row is owed at the part in Postgres and the mirror (${r && JSON.stringify({ s: r.status, p: r.price_usd, n: r.note })})`);
    ok((await rl.owePartOfVoid(ev, { from: "held; served", priceUsd: 0.03, note: "again" })) === false && (await pgRows("evidence = $1", [ev])).length === 1, "a second booking changes nothing: owed exactly once");
    ok((await rl.claimRefundForSend(Number(r.id), "refund-run")) === true, "its mark is owed again, so a refund send can claim it");
  }
} finally {
  await sdb.__dropStateSchema();
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

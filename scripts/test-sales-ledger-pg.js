// The sales ledger against a REAL Postgres (STATE_DATABASE_URL; CI fails
// without it): both tables of the SQLite file are imported once at the first
// boot with the database on and never again, every write lands in Postgres
// (and in the file, write-through) in call order, one tx carries one feedback
// row, an attestation is written once, the boot sweep reclassifies our own
// wallets in the table, and a fresh process reads the table, not the file.
//
//   STATE_DATABASE_URL=postgres://... node scripts/test-sales-ledger-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync, existsSync, utimesSync } from "node:fs";
import { childJson } from "./lib/child-json.js";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-sales-ledger-pg" });

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = mkdtempSync(join(tmpdir(), "sales-pg-"));
const FILE = join(DIR, "agent402-sales.db");
process.env.SALES_LEDGER_DB = FILE;
process.env.LEDGER_MIRROR_MARGIN_MS = "400";
// Only the refreshes the test asks for: the timer would take part of a burst.
process.env.LEDGER_MIRROR_REFRESH_MS ||= "1000000000";
const BUYER = "0x1111111111111111111111111111111111111111";
const BUYER2 = "0x2222222222222222222222222222222222222222";

// The file a volume would hold, as the file-only build wrote it.
{
  const f = new Database(FILE);
  f.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, slug TEXT NOT NULL, price_usd REAL NOT NULL, rail TEXT NOT NULL, network TEXT, payer TEXT, tx TEXT, internal INTEGER NOT NULL, wire TEXT, quote_usd REAL, response_sha256 TEXT, attest_uid TEXT, attest_tx TEXT);
    CREATE TABLE sale_feedback (tx TEXT PRIMARY KEY, sale_id INTEGER NOT NULL, slug TEXT NOT NULL, payer TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT, ts INTEGER NOT NULL)`);
  const ins = f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire, quote_usd) VALUES (?,?,?,?,?,?,?,?,?,?)");
  ins.run(Date.now() - 86_400_000, "hash", 0.001, "usdc", "base", BUYER, "0xfile1", 0, "x402", null);
  ins.run(Date.now() - 3600_000, "v1-chat-metered", 0.004, "usdc", "base", BUYER2, "0xfile2", 0, "mpp", 0.01);
  ins.run(Date.now() - 1000, "hash", 0.001, "heartbeat", null, null, null, 1, null, null);
  f.prepare("INSERT INTO sale_feedback (tx, sale_id, slug, payer, verdict, reason, ts) VALUES (?,?,?,?,?,?,?)").run("0xfile1", 1, "hash", BUYER, "good", "fine", Date.now() - 1000);
  f.close();
}

const sdb = await import("../src/state-db.js");
const sl = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");
const BURNER = [...OUR_EVM_WALLETS][0].toLowerCase();
const S = sdb.stateDbSchema();
const q = async (sql, params = []) => (await sdb.stateQuery(sql, params)).rows;

try {
  ok(sl.salesLedgerBackend === "pg" && sl.salesPersistent === true, "the ledger reports the database backend and counts as persistent");
  await sl.salesLedgerReady();

  // ---- (1) import once, both tables ------------------------------------------
  let s = sl.salesSummary({ detailed: true });
  ok(s.totals.external.sales === 2 && s.totals.internal.sales === 1 && s.totals.external.revenueUsd === 0.005, `the file's sales are imported (${JSON.stringify(s.totals)})`);
  ok(sl.saleByTx("0xfile2")?.id === 2 && sl.saleByTx("0xfile2")?.wire === "mpp", "a sale is readable by tx with the file's id");
  ok(sl.feedbackForTx("0xfile1")?.verdict === "good", "the feedback table is imported too");
  const mark = await sdb.imports.done("agent402-sales.db");
  ok(mark && mark.source === FILE, "the import is marked under the file's basename");
  ok((await q(`SELECT count(*)::int AS n FROM ${S}.sales`))[0].n === 3 && (await q(`SELECT count(*)::int AS n FROM ${S}.sale_feedback`))[0].n === 1, "Postgres holds both tables");
  ok(sl.proofFeed().external.count === 1 && sl.proofFeed().external.latest.underQuote === true, "the metered proof reads from the mirror");

  // ---- M2: the first refresh after an import does not pull the import again --
  // (a child on its own schema, with a margin far wider than the boot, so
  // every imported row is inside it)
  {
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const n = await sl.salesLedgerRefresh();
      console.log(JSON.stringify({ n, imported: sl.salesSummary({ detailed: true }).totals.external.sales }));
      await sdb.__dropStateSchema(); await sdb.closeStateDb(); process.exit(0);
    `;
    const out = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], {
      env: { ...process.env, STATE_DB_SCHEMA: `${S}_imp`, LEDGER_MIRROR_MARGIN_MS: "60000", LEDGER_MIRROR_REFRESH_MS: "1000000000" }, cwd: ROOT, encoding: "utf8",
    }));
    ok(out.imported === 2 && out.n === 0, `M2: the first refresh after an import pulls none of the imported rows (${out.n}; mirror holds ${out.imported} external sales)`);
  }

  // ---- (2) writes land in call order, in Postgres and in the file -------------
  const p1 = sl.recordSale({ slug: "a-first", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xnew1", synthetic: false, wire: "x402" });
  const p2 = sl.recordSale({ slug: "b-second", priceUsd: 0.02, rail: "usdc", network: "base", payer: BUYER2, tx: "0xnew2", synthetic: false, wire: "mpp" });
  const p3 = sl.recordSale({ slug: "c-third", priceUsd: 0.03, rail: "usdc", network: "base", payer: BURNER, tx: "0xnew3", synthetic: false });
  ok([p1, p2, p3].every((p) => typeof p?.then === "function"), "recordSale returns a promise in database mode");
  ok((await Promise.all([p1, p2, p3])).every((v) => v === true), "every write resolves true once it is in Postgres");
  const ids = await q(`SELECT id::int AS id, slug FROM ${S}.sales WHERE tx IN ('0xnew1','0xnew2','0xnew3') ORDER BY id`);
  ok(ids.map((r) => r.slug).join() === "a-first,b-second,c-third" && ids[0].id === 4, `rows land in call order with ids continuing past the file's (${ids.map((r) => r.id).join()})`);
  ok(sl.saleByTx("0xnew3")?.internal === true, "a burner payer is classified internal at record time");
  s = sl.salesSummary({ detailed: true });
  ok(s.totals.external.sales === 4 && s.totals.internal.sales === 2, "the mirror has the landed rows");
  {
    const f = new Database(FILE, { readonly: true });
    const r = f.prepare("SELECT id, slug FROM sales WHERE tx = ?").get("0xnew2");
    f.close();
    ok(r && r.id === 5 && r.slug === "b-second", "write-through: the landed sale is also in the SQLite file with the same id");
  }
  ok((await sl.recordSale({})) === true && sl.saleByTx("") === null, "garbage input still records an unknown row and never throws");

  // ---- (3) one feedback row per tx; an attestation is written once -----------
  const sale = sl.saleByTx("0xnew1");
  const f1 = await sl.recordSaleFeedback({ tx: "0xnew1", saleId: sale.id, slug: sale.slug, payer: BUYER, verdict: "good", reason: "ok" });
  const f2 = await sl.recordSaleFeedback({ tx: "0xnew1", saleId: sale.id, slug: sale.slug, payer: BUYER, verdict: "bad", reason: "changed my mind" });
  ok(f1?.verdict === "good" && f2?.verdict === "bad", "feedback resolves the recorded row");
  ok((await q(`SELECT verdict FROM ${S}.sale_feedback WHERE tx = '0xnew1'`)).map((r) => r.verdict).join() === "bad", "one row per tx: the second verdict replaces the first");
  ok(sl.feedbackForTx("0xnew1")?.verdict === "bad" && sl.feedbackByTool({ days: 1 }).find((r) => r.slug === "a-first")?.bad === 1, "the mirror reads the replaced verdict");
  ok(sl.badFeedback({ days: 1 })[0]?.reason === "changed my mind", "the operator list carries the words");
  ok((await sl.recordSaleFeedback({ tx: "0xnew1", saleId: sale.id, slug: sale.slug, payer: BUYER, verdict: "meh" })) === null, "a verdict outside good/bad is refused");
  {
    const f = new Database(FILE, { readonly: true });
    const r = f.prepare("SELECT verdict FROM sale_feedback WHERE tx = ?").get("0xnew1");
    f.close();
    ok(r?.verdict === "bad", "write-through: the feedback row is in the file with the replaced verdict");
  }
  ok((await sl.setAttestation(sale.id, { uid: "0xuid1", attestTx: "0xatt1" })) === true, "the first attestation is written");
  ok((await sl.setAttestation(sale.id, { uid: "0xuid2", attestTx: "0xatt2" })) === false, "a second attestation for the same sale is a no-op");
  ok((await q(`SELECT attest_uid FROM ${S}.sales WHERE id = $1`, [sale.id]))[0].attest_uid === "0xuid1" && sl.saleByTx("0xnew1")?.attestUid === "0xuid1", "the first UID stands in Postgres and in the mirror");

  // ---- another container's row arrives on refresh -----------------------------
  await sdb.stateQuery(`INSERT INTO ${S}.sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES ($1, 'elsewhere', 0.05, 'usdc', 'base', $2, '0xelse', 0, 'x402')`, [Date.now(), BUYER2]);
  ok(sl.saleByTx("0xelse") === null, "before a refresh the mirror lacks the other container's row");
  await sl.salesLedgerRefresh();
  ok(sl.saleByTx("0xelse")?.slug === "elsewhere" && sl.salesSummary().totals.external.sales === 6, "after a refresh the mirror has it (2 imported + 2 recorded + the unknown-rail row + the other container's)");

  // ---- (1b) a second boot: no re-import, the boot sweep, a current table -------
  await sdb.stateQuery(`DELETE FROM ${S}.sales WHERE tx = '0xfile1'`); // only a test deletes; the file still holds the row
  await sdb.stateQuery(`INSERT INTO ${S}.sales (ts, slug, price_usd, rail, network, payer, tx, internal) VALUES ($1, 'late-burner', 0.01, 'usdc', 'base', $2, '0xlate', 0)`, [Date.now(), BURNER]);
  const childSrc = `
    process.env.SALES_LEDGER_DB = ${JSON.stringify(join(DIR, "absent", "agent402-sales.db"))};
    const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
    const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
    await sl.salesLedgerReady();
    const s = sl.salesSummary({ detailed: true });
    console.log(JSON.stringify({ totals: s.totals, file1: sl.saleByTx("0xfile1"), late: sl.saleByTx("0xlate"), new1: sl.saleByTx("0xnew1"), fb: sl.feedbackForTx("0xnew1"), else_: sl.saleByTx("0xelse") }));
    await sdb.closeStateDb();
  `;
  const out = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", childSrc], { env: { ...process.env }, cwd: ROOT, encoding: "utf8" }));
  ok(out.file1 === null, "a second boot does not import the file again (a row deleted from the table stays gone)");
  ok(out.late?.internal === true, "the boot sweep reclassifies a burner's row in the table");
  ok(out.new1?.attestUid === "0xuid1" && out.fb?.verdict === "bad" && out.else_?.slug === "elsewhere", "the second boot reads the table's current state");
  ok(out.totals.external.sales === 5 && out.totals.internal.sales === 3, `the second boot's totals: one external row deleted, one burner row swept internal (${JSON.stringify(out.totals)})`);
  ok(!existsSync(join(DIR, "absent", "agent402-sales.db")), "a boot with no file does not create one");

  // ---- roll-forward after a rollback -----------------------------------------
  const bootWithFile = () => childJson(execFileSync(process.execPath, ["--input-type=module", "-e", childSrc.replace(JSON.stringify(join(DIR, "absent", "agent402-sales.db")), JSON.stringify(FILE))], { env: { ...process.env }, cwd: ROOT, encoding: "utf8" }));
  // (a) an ordinary write-through: the file sits within the grace of the tables' newest row, so a file edit is not applied.
  ok((await sl.recordSale({ slug: "roll", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xroll1", synthetic: false })) === true, "a sale recorded by the database build (written through to the file)");
  { const f = new Database(FILE); f.prepare("UPDATE sale_feedback SET verdict = 'good' WHERE tx = '0xnew1'").run(); f.close(); }
  bootWithFile();
  ok((await q(`SELECT verdict FROM ${S}.sale_feedback WHERE tx = '0xnew1'`))[0].verdict === "bad", "a file written within the grace is not rolled forward (write-through, not a rollback)");
  // (b) the file-only build ran alone: a sale and a changed verdict in the file, past the grace.
  {
    const f = new Database(FILE);
    f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?, 'file-only', 0.07, 'usdc', 'base', ?, '0xfileonly', 0, 'x402')").run(Date.now(), BUYER2);
    f.prepare("UPDATE sale_feedback SET verdict = 'good', reason = 'rolled forward', ts = ? WHERE tx = '0xnew1'").run(Date.now());
    f.close();
    const future = new Date(Date.now() + 10 * 60_000);
    utimesSync(FILE, future, future);
  }
  const rolled = bootWithFile();
  ok((await q(`SELECT slug FROM ${S}.sales WHERE tx = '0xfileonly'`))[0]?.slug === "file-only", "a sale added to the file alone is in the database after the next boot");
  ok((await q(`SELECT verdict, reason FROM ${S}.sale_feedback WHERE tx = '0xnew1'`))[0]?.reason === "rolled forward", "a verdict changed in the file wins in the database");
  ok(rolled.fb?.verdict === "good" && rolled.file1?.tx === "0xfile1", "the booting instance reads the rolled-forward verdict, and a row the file still holds is back (insert-if-absent)");
  await sl.salesLedgerRefresh();
  ok(sl.saleByTx("0xfileonly")?.slug === "file-only", "a refresh brings the rolled-forward row into this instance's mirror");
  ok((await sl.recordSale({ slug: "after", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xafterroll", synthetic: false })) === true && sl.saleByTx("0xafterroll").id > sl.saleByTx("0xfileonly").id, "the id sequence continues past the rolled-forward rows");
  // A verdict in the file older than the table's is not applied, even past the grace.
  {
    const f = new Database(FILE);
    f.prepare("UPDATE sale_feedback SET verdict = 'bad', reason = 'stale', ts = 1 WHERE tx = '0xnew1'").run();
    f.close();
    const future = new Date(Date.now() + 20 * 60_000);
    utimesSync(FILE, future, future);
    bootWithFile();
    ok((await q(`SELECT reason FROM ${S}.sale_feedback WHERE tx = '0xnew1'`))[0]?.reason === "rolled forward", "an older verdict in the file never replaces the table's newer one");
  }

  // ---- M5: a cutover-window sale by the file-only build, its id taken, old mtime ----
  {
    const taken = sl.saleByTx("0xafterroll").id;
    const f = new Database(FILE);
    f.prepare("DELETE FROM sales WHERE id = ?").run(taken);
    f.prepare("INSERT INTO sales (id, ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?, ?, 'cutover', 0.02, 'usdc', 'base', ?, '0xcutover', 0, 'x402')").run(taken, Date.now(), BUYER2);
    f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal) VALUES (?, 'pow-cutover', 0, 'pow', NULL, NULL, NULL, 0)").run(Date.now());
    // Two sales naming one payment: both must land (a tx is not a sale's identity).
    f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?, 'monitor', 5, 'card', 'stripe', NULL, 'in_cutover-shared', 0, 'stripe-subscription')").run(Date.now());
    f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?, 'monitor-report', 0, 'card', 'stripe', NULL, 'in_cutover-shared', 0, 'stripe-subscription')").run(Date.now());
    f.close();
    const past = new Date(Date.now() - 30 * 60_000);
    utimesSync(FILE, past, past);
    bootWithFile();
    ok((await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE tx = '0xcutover'`))[0].n === 1 && (await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE slug = 'pow-cutover'`))[0].n === 1, "M5: sales the old build wrote to the file land at the next boot, under a taken id and an old mtime, with or without a tx");
    bootWithFile();
    ok((await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE tx = '0xcutover'`))[0].n === 1 && (await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE slug = 'pow-cutover'`))[0].n === 1, "M5: and a second boot inserts them no second time");
    ok((await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE tx = 'in_cutover-shared'`))[0].n === 2, "M5: two file sales sharing one tx both land, once each");
    ok((await q(`SELECT slug FROM ${S}.sales WHERE id = $1`, [taken]))[0]?.slug === "after", "M5: the table's own row under that id is untouched");
  }

  // ---- H13: a NUL in a buyer's words never stops the ledger -------------------
  {
    const sale = sl.saleByTx("0xnew2");
    const fbn = await sl.recordSaleFeedback({ tx: "0xnew2", saleId: sale.id, slug: sale.slug, payer: BUYER2, verdict: "bad", reason: "broken\u0000output" });
    ok(fbn?.verdict === "bad" && (await q(`SELECT reason FROM ${S}.sale_feedback WHERE tx = '0xnew2'`))[0]?.reason === "brokenoutput", "H13: a verdict whose reason carries a NUL is stored, NUL stripped");
    const f = new Database(FILE);
    f.prepare("INSERT INTO sale_feedback (tx, sale_id, slug, payer, verdict, reason, ts) VALUES ('0xnulfb', 1, 'hash', ?, 'bad', ?, ?)").run(BUYER, "x\u0000y", Date.now());
    f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal) VALUES (?, ?, 0.01, 'usdc', 'base', ?, '0xnulsale', 0)").run(Date.now(), "nul\u0000slug", BUYER);
    f.close();
    const out3 = bootWithFile();
    ok(out3.totals && (await q(`SELECT reason FROM ${S}.sale_feedback WHERE tx = '0xnulfb'`))[0]?.reason === "xy" && (await q(`SELECT slug FROM ${S}.sales WHERE tx = '0xnulsale'`))[0]?.slug === "nulslug", "H13: file rows with a NUL are imported and the ledger still loads");
    ok((await sl.recordSale({ slug: "after-nul", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xafternul", synthetic: false })) === true, "H13: a later sale still lands");
  }

  // ---- e5: salesLedgerFlush resolves only once a queued write is in Postgres ----
  {
    sl.recordSale({ slug: "flush", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xflush", synthetic: false }); // not awaited
    await sl.salesLedgerFlush();
    ok((await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE tx = '0xflush'`))[0].n === 1, "e5: a queued sale is in Postgres when the flush resolves");
  }

  // ---- M2: an import burst is not pulled again on every refresh ---------------
  {
    const vals = [];
    for (let i = 0; i < 10000; i++) vals.push(`(${Date.now()}, 'bulk', 0.001, 'usdc', 'base', '0xbulk${i}', 0)`);
    await sdb.stateQuery(`INSERT INTO ${S}.sales (ts, slug, price_usd, rail, network, tx, internal) VALUES ${vals.join(",")}`);
    const gap = () => new Promise((r) => setTimeout(r, Number(process.env.LEDGER_MIRROR_MARGIN_MS) + 300));
    await gap();
    const first = await sl.salesLedgerRefresh();
    await gap();
    const second = await sl.salesLedgerRefresh();
    ok(first >= 10000 && second === 0, `M2: a 10k-row burst is pulled once, and the next refresh pulls nothing (${first}, ${second})`);
  }

  // ---- a file with 130k sales in the reconcile window still loads ------------
  // The per-boot reconcile reads every file sale since the import mark; its
  // lowest ts was once taken with Math.min(...spread), which throws a
  // RangeError past ~110k arguments, so the first load never landed.
  {
    const bigDir = join(DIR, "big");
    const bigFile = join(bigDir, "agent402-sales.db");
    execFileSync("mkdir", ["-p", bigDir]);
    const f = new Database(bigFile);
    f.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, slug TEXT NOT NULL, price_usd REAL NOT NULL, rail TEXT NOT NULL, network TEXT, payer TEXT, tx TEXT, internal INTEGER NOT NULL, wire TEXT, quote_usd REAL, response_sha256 TEXT, attest_uid TEXT, attest_tx TEXT);
      CREATE TABLE sale_feedback (tx TEXT PRIMARY KEY, sale_id INTEGER NOT NULL, slug TEXT NOT NULL, payer TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT, ts INTEGER NOT NULL)`);
    const ins = f.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire) VALUES (?, ?, 0.001, 'usdc', 'base', NULL, ?, 0, 'x402')");
    const t0 = Date.now();
    f.transaction(() => { for (let i = 0; i < 130_000; i++) ins.run(t0 + i, `tool-${i % 17}`, `0xbig${i}`); })();
    f.close();
    const bigSchema = `${S}_big`;
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      const { unloadedStores } = await import(${JSON.stringify(join(ROOT, "src/store-retry.js"))});
      const loaded = await Promise.race([sl.salesLedgerReady().then(() => true), new Promise((r) => setTimeout(() => r(false), 60000))]);
      const landed = await sl.recordSale({ slug: "after-big", priceUsd: 0.01, rail: "usdc", network: "base", payer: null, tx: "0xafterbig" });
      const n = Number((await sdb.stateQuery("SELECT count(*) AS n FROM " + sdb.stateDbSchema() + ".sales")).rows[0].n);
      console.log(JSON.stringify({ loaded, unloaded: unloadedStores(), landed, n }));
      await sdb.__dropStateSchema(); await sdb.closeStateDb(); process.exit(0);
    `;
    const big = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], {
      env: { ...process.env, SALES_LEDGER_DB: bigFile, STATE_DB_SCHEMA: bigSchema, STATE_STORE_RETRY_MS: "500", LEDGER_MIRROR_REFRESH_MS: "1000000000" },
      cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20,
    }));
    ok(big.loaded && !big.unloaded.includes("sales ledger") && big.landed === true && big.n === 130_001,
      `130k file sales in the reconcile window: the ledger loads and a sale lands (${JSON.stringify(big)})`);
  }

  // ---- the arrival path: a column in the table, old rows read "unknown" -------
  {
    const unknownBefore = sl.salesByPath({ days: 30 }).unknown?.sales || 0;
    ok(unknownBefore >= 2, `rows imported from a file without the column read "unknown" (${unknownBefore})`);
    ok((await sl.recordSale({ slug: "via-mcp", priceUsd: 0.01, rail: "usdc", network: "base", payer: BUYER, tx: "0xviamcp", wire: "x402", via: "mcp" })) === true, "a sale with a path lands");
    ok((await sl.recordSale({ slug: "via-client", priceUsd: 0.02, rail: "usdc", network: "base", payer: BUYER2, tx: "0xviaclient", wire: "x402", via: "agent402-client/0.8.21" })) === true, "a client sale lands");
    const rows = await q(`SELECT tx, via FROM ${S}.sales WHERE tx IN ('0xviamcp', '0xviaclient', '0xfile2') ORDER BY tx`);
    ok(rows.find((r) => r.tx === "0xviamcp")?.via === "mcp" && rows.find((r) => r.tx === "0xviaclient")?.via === "agent402-client/0.8.21" && rows.find((r) => r.tx === "0xfile2")?.via === null, `Postgres stores the path, NULL on imported rows (${JSON.stringify(rows)})`);
    const bp = sl.salesByPath({ days: 30 });
    ok(bp.mcp?.sales === 1 && bp["agent402-client"]?.sales === 1 && bp["agent402-client"]?.payers === 1 && (bp.unknown?.sales || 0) === unknownBefore, `the mirror groups by path (${JSON.stringify({ mcp: bp.mcp, client: bp["agent402-client"] })})`);
    {
      const f = new Database(FILE, { readonly: true });
      const r = f.prepare("SELECT via FROM sales WHERE tx = ?").get("0xviaclient");
      f.close();
      ok(r?.via === "agent402-client/0.8.21", "write-through: the file row carries the path");
    }
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      console.log(JSON.stringify(sl.salesByPath({ days: 30 })));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const fresh = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent2", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    // (this process's mirror still holds a row the test deleted from the table; the table is the reference)
    const nullRows = (await q(`SELECT count(*)::int AS n FROM ${S}.sales WHERE via IS NULL AND internal = 0 AND rail IN ('usdc','marketplace','card','credits') AND ts >= $1`, [Date.now() - 30 * 86_400_000]))[0].n;
    ok(fresh.mcp?.sales === 1 && fresh["agent402-client"]?.sales === 1 && fresh.unknown?.sales === nullRows, `a fresh process reads the paths from the table, NULL as "unknown" (${JSON.stringify({ mcp: fresh.mcp?.sales, client: fresh["agent402-client"]?.sales, unknown: fresh.unknown?.sales, nullRows })})`);
  }

  // ---- the token a sale was paid in and its base units (src/paid-price.js paidTokenOf) ----
  {
    const CC = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
    ok((await sl.recordSale({ slug: "hash", priceUsd: 0.005, rail: "usdc", network: "robinhood", payer: BUYER, tx: "0xtok1", wire: "x402", asset: CC, tokenAmount: "125000000000000000" })) === true, "a token sale lands");
    ok((await sl.recordSale({ slug: "hash", priceUsd: 0.005, rail: "usdc", network: "robinhood", payer: BUYER, tx: "0xtok2", wire: "x402", asset: "not an address!", tokenAmount: "12.5" })) === true, "a sale with unreadable token fields lands");
    const rows = await q(`SELECT tx, asset, token_amount, price_usd FROM ${S}.sales WHERE tx IN ('0xtok1', '0xtok2', '0xfile2') ORDER BY tx`);
    const t1 = rows.find((r) => r.tx === "0xtok1"), t2 = rows.find((r) => r.tx === "0xtok2"), old = rows.find((r) => r.tx === "0xfile2");
    ok(t1?.asset === CC && t1?.token_amount === "125000000000000000" && Number(t1.price_usd) === 0.005, `Postgres keeps the token and its base units beside the USD price (${JSON.stringify(t1)})`);
    ok(t2 && t2.asset === null && t2.token_amount === null, "unreadable token fields are stored as NULL");
    ok(old && old.asset === null && old.token_amount === null, "an imported row from before the columns reads NULL");
    const f = new Database(FILE, { readonly: true });
    const w = f.prepare("SELECT asset, token_amount FROM sales WHERE tx = '0xtok1'").get();
    f.close();
    ok(w?.asset === CC && w?.token_amount === "125000000000000000", "the write-through file carries them too");
  }



  // ---- a card sale's named source: a column in the table, the mirror and the file ----
  {
    ok((await sl.recordSale({ slug: "dossier", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_src_pg", wire: "stripe-checkout", source: "ask402" })) === true, "a card sale with a source lands");
    ok((await sl.recordSale({ slug: "dossier", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_badsrc_pg", wire: "stripe-checkout", source: "typed by a visitor" })) === true, "a card sale with an unlisted source lands");
    const rows = await q(`SELECT tx, source FROM ${S}.sales WHERE tx IN ('pi_src_pg', 'pi_badsrc_pg', '0xfile2') ORDER BY tx`);
    ok(rows.find((r) => r.tx === "pi_src_pg")?.source === "ask402" && rows.find((r) => r.tx === "pi_badsrc_pg")?.source === null && rows.find((r) => r.tx === "0xfile2")?.source === null, `Postgres stores a listed source, NULL otherwise and on imported rows (${JSON.stringify(rows)})`);
    const by = sl.cardSalesBySource({ days: 30 });
    ok(by.sources.ask402?.sales === 1 && by.sources.ask402.revenueUsd === 2 && Object.keys(by.sources).length === 1 && by.noSource.sales >= 1, `the mirror counts card sales by source (${JSON.stringify(by)})`);
    {
      const f = new Database(FILE, { readonly: true });
      const r = f.prepare("SELECT source FROM sales WHERE tx = ?").get("pi_src_pg");
      f.close();
      ok(r?.source === "ask402", "write-through: the file row carries the source");
    }
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      console.log(JSON.stringify(sl.cardSalesBySource({ days: 30 })));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const fresh = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent3", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    ok(fresh.sources?.ask402?.sales === 1, `a fresh process reads the source from the table (${JSON.stringify(fresh.sources)})`);
  }

  // ---- revenue by payment source (src/revenue-sources.js) over the database ----
  {
    ok((await sl.recordSale({ slug: "echo", priceUsd: 0.003, quoteUsd: 0.003, rail: "aws", network: "aws:base", payer: null, tx: "awspay-pg-1", wire: "aws" })) === true, "an AWS Marketplace sale lands");
    ok((await sl.recordSale({ slug: "credits:starter", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: "key_pg", tx: "pi_pack_pg", wire: "stripe-checkout" })) === true, "a credits pack sale lands");
    ok((await sl.recordSale({ slug: "hash", priceUsd: 0.25, rail: "credits", network: "stripe", payer: "key_pg", tx: null, wire: "credits" })) === true, "a credits debit lands");
    const here = sl.salesBySource({ days: 30 });
    const line = (b, k) => b.sources.find((s) => s.source === k);
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      console.log(JSON.stringify({ bs: await sl.salesBySourceAsync({ days: 30 }), rev: sl.salesSummary({ days: 30 }).totals.external.revenueUsd }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const fresh = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent4", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    const all = fresh.bs.allTime;
    // The mirror here still holds 0xfile1 ($0.001, x402 on Base), deleted from the table above; every other line is the same.
    const rest = (b) => JSON.stringify(b.sources.filter((s) => s.source !== "x402"));
    ok(rest(fresh.bs.allTime) === rest(here.allTime) && line(here.allTime, "x402").sales - line(all, "x402").sales === 1 && Math.abs(line(here.allTime, "x402").usd - line(all, "x402").usd - 0.001) < 1e-9, "a fresh process reads the same breakdown from the table as this process's mirror, less the row only the mirror holds");
    const rh = line(all, "x402").byChain.find((c) => c.chain === "robinhood");
    const cc = rh?.byAsset?.find((a) => a.asset === "CASHCAT");
    ok(!line(all, "cashcat") && cc?.sales === 1 && cc.tokenAmount === "0.125" && cc.usd === 0.005 && rh.byAsset.reduce((n, a) => n + a.sales, 0) === rh.sales && line(all, "aws").sales === 1 && line(all, "aws").usd === 0.003, `the CASHCAT sub-row under Robinhood Chain (token amount, dollars at sale) and the AWS line come back from Postgres (${JSON.stringify([rh, line(all, "aws")])})`);
    ok(line(all, "credits").packsSold.sales === 1 && line(all, "credits").spent.sales === 1 && line(all, "credits").usd === 0.25 && all.usd === fresh.rev, `the pack is shown, not counted, and the total is the summary's external revenue (${all.usd} vs ${fresh.rev})`);
    ok(!JSON.stringify(fresh.bs).includes("awspay-pg-1"), "the breakdown carries no AWS payment id");
  }
  // ---- the operator's sales views, from a fresh process reading the table ----
  {
    const SOL = "So1AbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdEF";
    const SOL2 = SOL.replace("AbCdEf", "aBcDeF");
    ok((await sl.recordSale({ slug: "op-view", priceUsd: 0.04, rail: "usdc", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: SOL, tx: "solsig-op-1", wire: "x402" })) === true
      && (await sl.recordSale({ slug: "op-view", priceUsd: 0.04, rail: "usdc", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payer: SOL2, tx: "solsig-op-2", wire: "x402" })) === true
      && (await sl.recordSale({ slug: "op-view", priceUsd: 9, rail: "usdc", network: "base", payer: BURNER, tx: "0xopours", wire: "x402" })) === true, "the view's sales land");
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const t = await sl.operatorSalesByToolAsync({ days: "all", q: "op-view" });
      const w = await sl.operatorSalesByWalletAsync({ payer: ${JSON.stringify(SOL)}, days: 30 });
      const e = await sl.operatorSalesByWalletAsync({ payer: ${JSON.stringify(BUYER.toUpperCase().replace("0X", "0x"))}, days: "all" });
      console.log(JSON.stringify({ t, w, e }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const r = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent5", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    const row = r.t.rows.find((x) => x.slug === "op-view");
    ok(r.t.rows.length === 1 && row?.sales === 2 && row.revenueUsd === 0.08 && row.payers === 2, `per tool from the table: our own sale left out, two Solana payers kept apart (${JSON.stringify(row)})`);
    ok(r.w.sales === 1 && r.w.payer === SOL && r.w.bySlug[0]?.slug === "op-view" && r.w.byRail[0]?.network?.startsWith("solana:"), "per wallet from the table: the Solana payer in its own case only");
    ok(r.e.sales > 0 && r.e.bySlug.length > 0, `an EVM payer in another case reads its sales (${r.e.sales})`);
  }
  // ---- the operator's sales range, from a fresh process reading the table ----
  {
    const SOL = "So1AbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdEF";
    const SOL2 = SOL.replace("AbCdEf", "aBcDeF");
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const W = { from: String(Date.now() - 86400000), to: String(Date.now() + 60000) };
      const before = (await sdb.stateQuery("SELECT COUNT(*) AS n, MAX(updated_at) AS u FROM " + sdb.stateDbSchema() + ".sales")).rows[0];
      const slug = await sl.operatorSalesRangeAsync({ ...W, slug: "op-view" });
      const sol = await sl.operatorSalesRangeAsync({ ...W, payer: ${JSON.stringify(SOL)} });
      const folded = await sl.operatorSalesRangeAsync({ ...W, payer: ${JSON.stringify(SOL.toLowerCase())} });
      const evm = await sl.operatorSalesRangeAsync({ ...W, payer: ${JSON.stringify(BUYER.toUpperCase().replace("0X", "0x"))}, limit: "1000" });
      const evmLower = await sl.operatorSalesRangeAsync({ ...W, payer: ${JSON.stringify(BUYER)}, limit: "1000" });
      const groups = await sl.operatorSalesRangeAsync({ ...W, groupByPayer: "1", count: "1", sumUsd: "0.04" });
      const p1 = await sl.operatorSalesRangeAsync({ ...W, slug: "op-view", limit: "1" });
      const p2 = await sl.operatorSalesRangeAsync({ ...W, slug: "op-view", limit: "1", cursor: p1.nextCursor });
      let bad = null; try { await sl.operatorSalesRangeAsync({ ...W, slug: "x' OR '1'='1" }); } catch (e) { bad = e.statusCode; }
      const after = (await sdb.stateQuery("SELECT COUNT(*) AS n, MAX(updated_at) AS u FROM " + sdb.stateDbSchema() + ".sales")).rows[0];
      console.log(JSON.stringify({ slug, sol, folded, evm, evmLower, groups, p1, p2, bad, same: before.n === after.n && String(before.u) === String(after.u) }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const r = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent-range", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    ok(r.slug.rows.length === 2 && r.slug.rows.map((x) => x.tx).sort().join() === "solsig-op-1,solsig-op-2" && r.slug.rows.every((x) => x.priceUsd === 0.04), `the range reads the table's rows with their tx, our own sale left out (${JSON.stringify(r.slug.rows.map((x) => x.tx))})`);
    ok(r.sol.rows.length === 1 && r.sol.rows[0].payer === SOL && r.folded.rows.length === 0 && !r.slug.rows.some((x) => x.payer === SOL.toLowerCase()) && r.slug.rows.some((x) => x.payer === SOL2), "a Solana payer reads only its own case from the table");
    ok(r.evm.rows.length > 0 && JSON.stringify(r.evm.rows) === JSON.stringify(r.evmLower.rows), `an EVM payer in another case reads the same rows (${r.evm.rows.length})`);
    ok(r.groups.groups.map((g) => g.payer).sort().join() === [SOL, SOL2].sort().join(), "the group read finds each one-sale $0.04 payer");
    ok(r.p1.rows.length === 1 && r.p2.rows.length === 1 && r.p1.rows[0].id !== r.p2.rows[0].id && typeof r.p1.nextCursor === "string", "the cursor pages over the table's rows");
    ok(r.bad === 400 && r.same === true, "an injection attempt is refused and the reads wrote nothing to the table");
  }
  // ---- an own AWS buy marked internal lands in the table, not only the mirror ----
  {
    ok((await sl.recordSale({ slug: "echo", priceUsd: 0.001, quoteUsd: 0.001, rail: "aws", network: "aws:base", payer: null, tx: "awspay-pg-own-1", wire: "aws" })) === true, "the aws sale lands");
    await sl.salesLedgerFlush();
    const dry = await sl.markAwsSalesInternal({ paymentId: "awspay-pg-own-1" });
    const done = await sl.markAwsSalesInternal({ paymentId: "awspay-pg-own-1", apply: true });
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const again = await sl.markAwsSalesInternal({ paymentId: "awspay-pg-own-1" });
      const r = await sdb.stateQuery("SELECT internal FROM " + sdb.stateDbSchema() + ".sales WHERE tx = $1", ["awspay-pg-own-1"]);
      console.log(JSON.stringify({ again, internal: r.rows.map((x) => Number(x.internal)) }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const r = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent6", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    ok(dry.matched.length === 1 && dry.changed === 0 && done.changed === 1, `marked internal in database mode (${JSON.stringify({ dry, done })})`);
    ok(JSON.stringify(r.internal) === "[1]" && r.again.matched.length === 0, `a fresh process reads the row internal from the table (${JSON.stringify(r)})`);
  }

  // ---- the operator's AWS sales record (awsSalesPage) in database mode ----
  {
    // Another process books an AWS sale and a card sale; this process's
    // timer never pulls (its interval is set past the run), so the record
    // reads them only through its own fresh pull.
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const a = await sl.recordSale({ slug: "redact", priceUsd: 0.005, quoteUsd: 0.005, rail: "aws", network: "aws:base", payer: null, tx: "awspay-pg-other", wire: "aws" });
      const c = await sl.recordSale({ slug: "brief", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_pg_record_ctl", wire: "stripe-checkout" });
      await sl.salesLedgerFlush();
      console.log(JSON.stringify({ a, c }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const w = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent-awsrec", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    const page = await sl.awsSalesPage();
    const ids = page.rows.map((r) => r.paymentId);
    const dbIds = (await q(`SELECT tx FROM ${S}.sales WHERE rail = 'aws' ORDER BY ts DESC, id DESC`)).map((r) => r.tx);
    ok(w.a === true && w.c === true && ids[0] === "awspay-pg-other" && JSON.stringify(ids) === JSON.stringify(dbIds), `the record is the table's aws rows, newest first, another process's included (${ids.join(",")})`);
    ok(!JSON.stringify(page).includes("pi_pg_record_ctl") && page.rows.every((r) => !/^0x|^pi_|^sol/.test(String(r.paymentId))), "no other rail's row appears in it");
    const own = page.rows.find((r) => r.paymentId === "awspay-pg-own-1");
    ok(own?.internal === true && page.rows.find((r) => r.paymentId === "awspay-pg-other")?.internal === false && page.allTime.sales === dbIds.length && page.allTime.outside.sales === dbIds.length - 1, `the internal flag and the totals read the table (${JSON.stringify(page.allTime)})`);
    const p1 = await sl.awsSalesPage({ limit: 1 });
    const p2 = await sl.awsSalesPage({ limit: 1, cursor: p1.nextCursor });
    ok(p1.rows[0]?.paymentId === dbIds[0] && p2.rows[0]?.paymentId === dbIds[1], "the cursor pages the record in database mode too");
  }

  // ---- our own credits key and card email (src/own-sales.js): booked internal, and the backfill ----
  {
    const own = await import("../src/own-sales.js");
    const KEY = "dddddddddddd", OTHER = "eeeeeeeeeeee";
    ok((await sl.recordSale({ slug: "echo", priceUsd: 0.2, rail: "credits", network: "stripe", payer: KEY, tx: null, wire: "credits", creditsKey: KEY })) === true, "a credits call on a key not yet listed lands");
    ok((await sl.recordSale({ slug: "brief", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_pgown1", wire: "stripe-checkout" })) === true, "a card checkout lands");
    await sl.salesLedgerFlush();
    process.env.OWN_CREDITS_KEY_IDS = KEY;
    own._resetOwnSales();
    ok((await sl.recordSale({ slug: "echo", priceUsd: 0.3, rail: "credits", network: "stripe", payer: KEY, tx: null, wire: "credits", creditsKey: KEY })) === true && (await sl.recordSale({ slug: "echo", priceUsd: 0.4, rail: "credits", network: "stripe", payer: OTHER, tx: null, wire: "credits", creditsKey: OTHER })) === true, "a listed and an unlisted key's calls land");
    await sl.salesLedgerFlush();
    const live = await q(`SELECT credits_key, price_usd, internal FROM ${S}.sales WHERE credits_key = ANY($1::text[]) ORDER BY id`, [[KEY, OTHER]]);
    ok(JSON.stringify(live.map((r) => [r.credits_key, Number(r.price_usd), Number(r.internal)])) === JSON.stringify([[KEY, 0.2, 0], [KEY, 0.3, 1], [OTHER, 0.4, 0]]), `in the table: the listed key's new call internal, the older one and the unlisted key outside (${JSON.stringify(live)})`);
    const c0 = sl.cardSales({ days: 30 });
    const prev = await sl.markOwnSalesInternal({ paymentIds: ["pi_pgown1"] });
    const done = await sl.markOwnSalesInternal({ paymentIds: ["pi_pgown1"], confirm: true });
    const c1 = sl.cardSales({ days: 30 });
    ok(prev.matched.length === 2 && prev.changed === 0 && done.changed === 2 && c1.allTimeCount === c0.allTimeCount - 1, `preview then confirm marks the older own call and the named checkout (only the checkout is a card payment) (${JSON.stringify({ prev: prev.matched.length, done: done.changed })})`);
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      const again = await sl.markOwnSalesInternal({ paymentIds: ["pi_pgown1"], confirm: true });
      const r = await sdb.stateQuery("SELECT COALESCE(credits_key, tx) AS k, internal FROM " + sdb.stateDbSchema() + ".sales WHERE credits_key = ANY($1::text[]) OR tx = $2 ORDER BY id", [[${JSON.stringify(KEY)}, ${JSON.stringify(OTHER)}], "pi_pgown1"]);
      console.log(JSON.stringify({ again: again.changed, matched: again.matched.length, rows: r.rows.map((x) => [x.k, Number(x.internal)]) }));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const r = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent7", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    ok(r.again === 0 && r.matched === 0 && JSON.stringify(r.rows) === JSON.stringify([[KEY, 1], ["pi_pgown1", 1], [KEY, 1], [OTHER, 0]]), `a fresh process reads the marks from the table, the unlisted key outside, and a re-run is a no-op (${JSON.stringify(r)})`);
    delete process.env.OWN_CREDITS_KEY_IDS;
    own._resetOwnSales();
  }

  // ---- an invoice's row follows its charge down only when that one payment paid it whole ----
  {
    for (const [tx, usd] of [["in_pgwhole", 4], ["in_pgsplit", 7]]) await sl.recordSale({ slug: "monitor", priceUsd: usd, rail: "card", network: "stripe", payer: null, tx, wire: "stripe-subscription" });
    await sl.salesLedgerFlush();
    const mark = async (tx, o) => { await sl.markCardChargeReversed([tx], o); const v = (await q(`SELECT refunded_usd FROM ${S}.sales WHERE tx = $1`, [tx]))[0].refunded_usd; return v === null ? "null" : Number(v); };
    const whole = [await mark("in_pgwhole", { refundedUsd: 4, chargedUsd: 4 }), await mark("in_pgwhole", { refundedUsd: 1, chargedUsd: 4 }), await mark("in_pgwhole", { refundedUsd: 0, chargedUsd: 4 })];
    ok(whole.join() === "4,1,null", `an invoice one payment paid whole follows that charge's total down, and nothing refunded is stored as none (${whole})`);
    const split = [await mark("in_pgsplit", { refundedUsd: 2, chargedUsd: 3 }), await mark("in_pgsplit", { refundedUsd: 1, chargedUsd: 3 }), await mark("in_pgsplit", { refundedUsd: 0, chargedUsd: 3 }), await mark("in_pgsplit", { refundedUsd: 3, chargedUsd: 3 })];
    ok(split.join() === "2,2,2,3", `an invoice a payment did not pay whole is never lowered by that payment's total; it only grows (${split})`);
    const over = await mark("in_pgwhole", { refundedUsd: 9, chargedUsd: 4 });
    ok(over === 4, `a total above the price is stored as the price (${over})`);
  }
  // ---- a refunded or disputed card charge leaves the card payments line (markCardChargeReversed) ----
  {
    const c0 = sl.cardSales({ days: 30 });
    ok((await sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: null, tx: "pi_pgpack", wire: "stripe-checkout" })) === true
      && (await sl.recordSale({ slug: "monitor", priceUsd: 4, rail: "card", network: "stripe", payer: null, tx: "in_pgsub", wire: "stripe-subscription" })) === true, "a pack and an invoice land");
    await sl.salesLedgerFlush();
    const c1 = sl.cardSales({ days: 30 });
    ok(c1.allTimeCount === c0.allTimeCount + 2 && Math.abs(c1.allTimeUsd - c0.allTimeUsd - 24) < 1e-9, "both are card payments");
    ok((await sl.markCardChargeReversed(["pi_pgpack"], { refundedUsd: 5 })) === 1, "a partial refund marks the pack row");
    const back = async (o) => { await sl.markCardChargeReversed(["pi_pgpack"], o); return Number((await q(`SELECT refunded_usd FROM ${S}.sales WHERE tx = 'pi_pgpack'`))[0].refunded_usd); };
    const seq = [await back({ refundedUsd: 3 }), await back({ refundedUsd: 3, chargedUsd: 20 }), await back({ refundedUsd: 0, chargedUsd: 20 }), await back({ refundedUsd: 5, chargedUsd: 20 })];
    ok(seq.join() === "5,3,0,5", `a total read from the charge replaces the stored one, also downward; one that was not only grows (${seq})`);
    ok((await sl.markCardChargeReversed(["pi_other", "in_pgsub"], { disputed: true })) === 1, "a dispute marks the invoice row by its invoice id");
    const c2 = sl.cardSales({ days: 30 });
    ok(c2.allTimeCount === c0.allTimeCount + 1 && Math.abs(c2.allTimeUsd - c0.allTimeUsd - 15) < 1e-9, `the pack counts what was kept and the disputed invoice leaves (${JSON.stringify(c2)})`);
    const row = (await q(`SELECT refunded_usd, disputed, price_usd FROM ${S}.sales WHERE tx = ANY($1::text[]) ORDER BY tx`, [["in_pgsub", "pi_pgpack"]]));
    ok(JSON.stringify(row.map((r) => [Number(r.refunded_usd), Number(r.disputed), Number(r.price_usd)])) === JSON.stringify([[0, 1, 4], [5, 0, 20]]), `the table keeps the marks and the prices (${JSON.stringify(row)})`);
    ok((await sl.markCardDisputeClosed(["in_pgsub"], { won: true })) === 1 && (await sl.markCardChargeReversed(["pi_pgpack"], { refundedUsd: 20, fullyRefunded: true })) === 1, "a won dispute clears; a full refund marks");
    const src = `
      const sl = await import(${JSON.stringify(join(ROOT, "src/sales-ledger.js"))});
      const sdb = await import(${JSON.stringify(join(ROOT, "src/state-db.js"))});
      await sl.salesLedgerReady();
      console.log(JSON.stringify(sl.cardSales({ days: 30 })));
      await sdb.closeStateDb(); process.exit(0);
    `;
    const fresh = childJson(execFileSync(process.execPath, ["--input-type=module", "-e", src], { env: { ...process.env, SALES_LEDGER_DB: join(DIR, "absent8", "agent402-sales.db") }, cwd: ROOT, encoding: "utf8" }));
    ok(fresh.allTimeCount === c0.allTimeCount + 1 && Math.abs(fresh.allTimeUsd - c0.allTimeUsd - 4) < 1e-9, `a fresh process reads the marks from the table: the refunded pack out, the invoice back (${JSON.stringify(fresh)})`);
  }

  // ---- where the buyer came from (src/buyer-origin.js): a label only ----
  {
    ok((await sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0xorig1", wire: "x402", buyerOrigin: "dir-one" })) === true
      && (await sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0xorig2", wire: "x402", buyerOrigin: "aws" })) === true, "two sales with an origin land");
    const rows = await q(`SELECT tx, buyer_origin FROM ${S}.sales WHERE tx IN ('0xorig1', '0xorig2', '0xfile2') ORDER BY tx`);
    const o1 = rows.find((r) => r.tx === "0xorig1"), o2 = rows.find((r) => r.tx === "0xorig2"), old = rows.find((r) => r.tx === "0xfile2");
    ok(o1?.buyer_origin === "dir-one", `Postgres keeps the label (${JSON.stringify(o1)})`);
    ok(o2 && o2.buyer_origin === null, "a reserved word is never stored as a label (NULL)");
    ok(old && old.buyer_origin === null, "an imported row from before the column reads NULL");
    const v = await sl.operatorSalesByOriginAsync({ days: 1 });
    ok(v.origins.find((x) => x.origin === "dir-one")?.sales >= 1, "the mirror the operator view reads carries the label");
  }

  // ---- the buyer's country and region for tax records (src/buyer-location.js) ----
  {
    ok((await sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0xloc1", wire: "x402", buyerCountry: "US", buyerRegion: "US-NC" })) === true, "a located sale lands");
    ok((await sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "usdc", network: "base", payer: BUYER, tx: "0xloc2", wire: "x402", buyerCountry: "usa", buyerRegion: "NC" })) === true, "a sale with unclean location fields lands");
    const rows = await q(`SELECT tx, buyer_country, buyer_region FROM ${S}.sales WHERE tx IN ('0xloc1', '0xloc2', '0xfile2') ORDER BY tx`);
    const l1 = rows.find((r) => r.tx === "0xloc1"), l2 = rows.find((r) => r.tx === "0xloc2"), old = rows.find((r) => r.tx === "0xfile2");
    ok(l1?.buyer_country === "US" && l1?.buyer_region === "US-NC", `Postgres keeps the buyer's country and region (${JSON.stringify(l1)})`);
    ok(l2 && l2.buyer_country === null && l2.buyer_region === null, "unclean location fields are stored as NULL");
    ok(old && old.buyer_country === null && old.buyer_region === null, "an imported row from before the columns reads NULL");
    const mirrored = sl.externalSalesForSlugs(["tts"], 0, Date.now() + 1000).find((r) => r.tx === "0xloc1");
    ok(mirrored?.buyerRegion === "US-NC", "the mirror the tax report reads carries the region");
    const K = "abcdef012345";
    ok((await sl.recordSale({ slug: "credits:credits-20", priceUsd: 20, rail: "card-prepaid", network: "stripe", payer: K, tx: "pi_taxpg", wire: "stripe-checkout", taxStatus: "consumer-unverified" })) === true, "a consumer-unverified credits sale lands");
    ok((await sl.relabelCreditsTax(["pi_taxpg"])) === 1, "the relabel moves it in Postgres");
    const tr = (await q(`SELECT tax_status, price_usd FROM ${S}.sales WHERE tx = 'pi_taxpg'`))[0];
    ok(tr?.tax_status === "reverse-charge" && Number(tr.price_usd) === 20, `relabeled reverse-charge, amount unchanged (${JSON.stringify(tr)})`);
    ok((await sl.recordSale({ slug: "tts", priceUsd: 0.05, rail: "credits", network: "stripe", payer: K, tx: null, wire: "credits", creditsKey: K })) === true, "a credits debit with its key lands");
    const ck = (await q(`SELECT payer, credits_key FROM ${S}.sales WHERE rail = 'credits' AND credits_key = $1`, [K]))[0];
    ok(ck && ck.payer === null && ck.credits_key === K, `Postgres keeps the key in credits_key while payer stays NULL (${JSON.stringify(ck)})`);
    ok(sl.externalSalesForSlugs(["tts"], 0, Date.now() + 1000).some((r) => r.rail === "credits" && r.creditsKey === K), "the mirror the tax report reads carries the key");
  }} finally {
  await sdb.__dropStateSchema();
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// The receipt log on a REAL Postgres (src/receipt-log-store.js,
// src/receipt-log.js with STATE_DATABASE_URL): the tables are made once by
// two loaders, a close waits for a write in flight and a write that waited
// on a close adds nothing, two builders seal one root and write the same
// level rows, a sealed day takes no leaf and no second seal, a late receipt
// is carried, a build with the leaves unreadable seals nothing, a build that
// stopped after writing some level rows resumes to the same root, leaves
// page in byte order, the repair pass reads the receipt stores, and old
// days' hashes and level rows are deleted a bounded number at a time.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { createHash } from "node:crypto";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-receipt-log-pg" });
process.env.RECEIPT_LOG = "on";
delete process.env.RECEIPT_LOG_ONCHAIN;
delete process.env.SIGNING_HALTED;
delete process.env.FREE_MODE;
delete process.env.REDIS_URL; // this suite reads no shared limit
delete process.env.LEDGER_JOURNAL_REDIS;
const sdb = await import("../src/state-db.js");
const store = await import("../src/receipt-log-store.js");
const T = await import("../src/receipt-log-tree.js");
const log = await import("../src/receipt-log.js");
const log2 = await import("../src/receipt-log.js?replica=2"); // a second builder with its own queue and cache, on the same database
const receiptStore = await import("../src/receipt-store.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const hx = (s) => sha(s).toString("hex");
const jws = (s) => `aGVhZA.${Buffer.from(s).toString("base64url")}.c2ln`;
const at = (day, hms = "12:00:00") => Date.parse(`${day}T${hms}.000Z`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settled = async (p, ms) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);
const S = sdb.stateDbSchema();
const count = async (sql, params = []) => Number((await sdb.stateQuery(sql, params)).rows[0].n);

try {
  ok(store.receiptLogBackend === "pg", "the log is on the database");
  const D1 = "2026-04-02", D2 = "2026-04-03", D3 = "2026-04-04";
  // Two loaders on an empty schema.
  const first = Array.from({ length: 30 }, (_, i) => hx(`a${i}`)), second = Array.from({ length: 30 }, (_, i) => hx(`a${i + 20}`));
  const [w1, w2] = await Promise.all([store.appendLeaves(D1, first), store.appendLeaves(D1, second)]);
  ok(w1.closed === false && w2.closed === false && (await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_leaves WHERE day = $1`, [D1])) === 50 && (await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_days`)) === 1, "two writers on an empty schema make the tables once; overlapping batches land as one leaf per receipt");
  const cols = (await sdb.stateQuery("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'receipt_log_leaves' ORDER BY 1", [S])).rows.map((r) => r.column_name).join(",");
  ok(cols === "day,h", "a leaf row holds a hash and a day and nothing else");

  // A write in flight holds the day open: the close waits for it.
  {
    await store.ensureDay(D2);
    let release, locked;
    const gate = new Promise((r) => { release = r; });
    const holding = new Promise((r) => { locked = r; });
    const writer = sdb.withStateTx(async (c) => { await c.query(`SELECT 1 FROM ${S}.receipt_log_days WHERE day = $1 FOR SHARE`, [D2]); locked(); await gate; });
    await holding;
    const closing = store.closeDay(D2);
    const early = await settled(closing, 400);
    release();
    await writer; await closing;
    ok(early === false && (await store.getDay(D2)).status === "closing", "a close waits for a write that holds the day's row, then closes the day");
  }
  // A write that waited on a close adds nothing and reports the day closed.
  {
    await store.ensureDay(D3);
    let release;
    const gate = new Promise((r) => { release = r; });
    let locked;
    const holding = new Promise((r) => { locked = r; });
    const closer = sdb.withStateTx(async (c) => { await c.query(`UPDATE ${S}.receipt_log_days SET status = 'closing' WHERE day = $1`, [D3]); locked(); await gate; });
    await holding;
    const lateHash = hx("written during the close");
    const writing = store.appendLeaves(D3, [lateHash]);
    const early = await settled(writing, 400);
    release();
    await closer;
    const r = await writing;
    ok(early === false && r.closed === true && (await store.dayOfLeaf(lateHash)) === null && (await store.leavesOf(D3)).length === 0, "a write that started while a close was under way waits for it, then adds nothing: no leaf can slip into a closing day");
  }

  // Two builders, one root.
  const due = at(D2, "00:15:00");
  const [b1, b2] = await Promise.all([log.buildDay(D1, { now: due }), log2.buildDay(D1, { now: due })]);
  const expect = T.buildTree(D1, await store.dayKey(D1), [...new Set([...first, ...second])].map((h) => Buffer.from(h, "hex")));
  const levelRows = await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_levels WHERE day = $1`, [D1]);
  const wantRows = [...T.levelChunks(expect)].length;
  ok(b1.status === "sealed" && b1.count === 50 && b1.root === expect.root.toString("hex") && b2.root === b1.root && b2.sealedAt === b1.sealedAt && levelRows === wantRows && wantRows > 22, `two replicas building one day at once seal one count and one root and leave one set of level rows (${levelRows})`);
  {
    const heldBefore = await count(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = $1`, [S]);
    ok((await store.receiptLogDataHeld()) === true && (await count(`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = $1`, [S])) === heldBefore, "asking whether any hash is held reads true on the database and makes no table");
    const page1 = await store.leavesPage(D1, "", 20), page2 = await store.leavesPage(D1, page1.at(-1), 100);
    const all = [...page1, ...page2];
    ok(all.length === 50 && all.every((h, i) => i === 0 || Buffer.compare(Buffer.from(all[i - 1], "hex"), Buffer.from(h, "hex")) < 0), "the leaves of a day page in ascending order of their bytes, each once");
    const k1 = await store.dayKey(D1), k2 = await store.dayKey(D2);
    const dayRowText = JSON.stringify(await store.getDay(D1)) + JSON.stringify(await store.listSealedDays({}));
    ok(k1.length === 32 && !k1.equals(k2) && !dayRowText.includes(k1.toString("hex")), "each day has its own key, and no day row that is answered carries it");
  }
  {
    const extra = hx("made up later");
    const a = await store.appendLeaves(D1, [extra]);
    const again = await store.sealDay(D1, { count: 51, root: "f".repeat(64) });
    await store.closeDay(D1);
    const row = await store.getDay(D1);
    ok(a.closed === true && (await store.dayOfLeaf(extra)) === null && again.root === b1.root && again.count === 50 && row.status === "sealed" && (await store.leavesOf(D1)).length === 50, "a sealed day takes no leaf, and a second seal or close changes nothing");
  }
  // A late receipt is carried to the next open day (D2 and D3 are closing, so it lands in the day after).
  {
    const late = jws("late receipt");
    log.noteReceiptSigned(late, { iat: `${D1}T23:59:59.000Z` });
    const flushed = await log.flushReceiptLog(at("2026-04-05", "00:20:00"));
    const day = (await store.dayOfLeaf(T.receiptHash(late).toString("hex")))?.day;
    ok(flushed === true && day === "2026-04-05" && (await store.leavesOf(D1)).length === 50, "a receipt for a sealed day is carried to the earliest open day, and the sealed day is untouched");
    const sealed = await log.buildDay("2026-04-05", { now: at("2026-04-06", "00:15:00") });
    const p = await log.inclusionProof(late), p2 = await log2.inclusionProof(late);
    ok(p.status === "included" && p.day === "2026-04-05" && T.rootFromProof(T.receiptHash(late), p.proof).toString("hex") === sealed.root && JSON.stringify(p2.proof) === JSON.stringify(p.proof), "its proof names the day it was placed in and reads to that day's root, the same from either replica");
  }
  // The leaves cannot be read during a build: nothing is sealed, then the build resumes.
  {
    await store.appendLeaves("2026-04-07", [hx("g1"), hx("g2"), hx("g3")]);
    await sdb.stateQuery(`ALTER TABLE ${S}.receipt_log_leaves RENAME TO receipt_log_leaves_away`);
    let threw = false;
    try { await log.buildDay("2026-04-07", { now: at("2026-04-08", "01:00:00") }); } catch { threw = true; }
    const mid = await store.getDay("2026-04-07");
    await sdb.stateQuery(`ALTER TABLE ${S}.receipt_log_leaves_away RENAME TO receipt_log_leaves`);
    const done = await log.buildDay("2026-04-07", { now: at("2026-04-08", "01:05:00") });
    ok(threw && mid.status === "closing" && mid.root === null && mid.count === null && done.status === "sealed" && done.count === 3 && done.root === T.buildTree("2026-04-07", await store.dayKey("2026-04-07"), [hx("g1"), hx("g2"), hx("g3")].map((h) => Buffer.from(h, "hex"))).root.toString("hex"), "with the leaves unreadable the build seals nothing and writes no partial root; run again, it seals the right one");
  }

  // A build that stopped after writing some level rows: the next build writes the rest and seals the same root.
  {
    const day = "2026-04-09";
    const hs = Array.from({ length: 300 }, (_, i) => hx(`h${i}`));
    await store.appendLeaves(day, hs);
    await store.closeDay(day);
    const tree = T.buildTree(day, await store.dayKey(day), hs.map((h) => Buffer.from(h, "hex")));
    const rows = [...T.levelChunks(tree)];
    await store.putLevelChunks(day, rows.slice(0, 40)); // the process stopped here
    const mid = await store.getDay(day);
    const done = await log2.buildDay(day, { now: at("2026-04-10", "01:00:00") });
    const stored = await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_levels WHERE day = $1`, [day]);
    const p = await log.inclusionProofByHash(Buffer.from(hs[7], "hex"));
    ok(mid.status === "closing" && mid.root === null && done.status === "sealed" && done.root === tree.root.toString("hex") && stored === rows.length && p.status === "included" && T.rootFromProof(Buffer.from(hs[7], "hex"), p.proof).toString("hex") === done.root && p.proof.siblings.length === T.TREE_DEPTH, "a build that stopped part way through writing its level rows resumes to the same root, with each row once, and a proof reads from the stored rows");
  }
  // The repair pass reads both receipt stores on the database.
  {
    const now = at("2026-04-12", "09:00:00");
    const rec = (i, rail) => ({ id: `repair-${i}`, iat: new Date(now).toISOString(), rail, payer: rail === "x402" ? "0xaaaa00000000000000000000000000000000000a" : undefined, settlement: `0xsettle${i}`, slug: "hash" });
    const kept = jws("kept and not logged"), streamed = jws("streamed and not logged"), logged = jws("kept and logged");
    await receiptStore.storeIssuedReceipt(kept, rec(1, "x402"));
    await receiptStore.storeIssuedReceipt(logged, rec(2, "x402"));
    await receiptStore.storeStreamedReceipt("fetch-key-for-repair-1", streamed, rec(3, "credits"));
    await receiptStore.receiptStoreFlush();
    log.noteReceiptSigned(logged, { iat: new Date(now).toISOString() }, now);
    await log.flushReceiptLog(now);
    const r1 = await log.repairReceiptLog({ now }), r2 = await log2.repairReceiptLog({ now });
    const where = async (j) => (await store.dayOfLeaf(T.receiptHash(j).toString("hex")))?.day ?? null;
    ok(r1.added === 2 && r1.checked === 3 && r2.added === 0 && (await where(kept)) === "2026-04-12" && (await where(streamed)) === "2026-04-12" && !r1.error, "the repair pass adds each stored receipt of an unsealed day that has no leaf, from the kept receipts and the streamed ones, and a second replica's pass adds nothing");
  }
  // Old days: hashes and level rows are deleted a bounded number at a time; the root stays.
  {
    const day = "2026-04-09";
    const rootBefore = (await store.getDay(day)).root;
    const early = await store.expirableDays("2026-04-09", 10);
    const due = await store.expirableDays("2026-04-10", 10);
    const p1 = await store.expireDayPass(day, 100, 5);
    const midAnswers = [];
    for (const i of [0, 7, 150, 299]) { try { midAnswers.push((await log2.inclusionProofByHash(Buffer.from(hx(`h${i}`), "hex"), { iatDay: day })).status); } catch (e) { midAnswers.push(`threw: ${e.message}`); } }
    ok(midAnswers.every((x) => x === "expired") && (await store.getDay(day)).expiringAt === 5 && (await store.getDay(day)).expiredAt === null, `part-way through a day's deletion a proof asked of either replica is answered as no longer kept (${[...new Set(midAnswers)].join(", ")})`);
    let passes = 1, last = p1;
    while (!last.done && passes < 40) { last = await store.expireDayPass(day, 100, 5); passes++; }
    const again = await store.expireDayPass(day, 100, 6);
    const row = await store.getDay(day);
    const left = (await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_leaves WHERE day = $1`, [day])) + (await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_levels WHERE day = $1`, [day]));
    const open = await store.expireDayPass("2026-04-12", 100, 5);
    ok(!early.includes(day) && due.includes(day) && p1.leaves === 100 && p1.levels === 100 && p1.done === false && passes > 2 && last.done && again.done && again.leaves === 0 && left === 0 && row.status === "sealed" && row.root === rootBefore && row.expiredAt === 5 && open.done === false && (await count(`SELECT COUNT(*) AS n FROM ${S}.receipt_log_leaves WHERE day = $1`, ["2026-04-12"])) === 3, `a sealed day's hashes and level rows are deleted at most a set number a pass (${passes} passes), a pass after the last changes nothing, the root stays, and a day that is not sealed loses nothing`);
    const gone = await log.inclusionProofByHash(Buffer.from(hx("h7"), "hex"), { iatDay: day });
    ok(gone.status === "expired" && gone.day === day && (await log.publicDayOf(day)).root === rootBefore, "a proof asked for that day is answered as no longer kept, and the day's root is still served");
  }
} catch (e) {
  fail++; console.error("FAIL - threw:", e?.stack || e);
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* best effort */ }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

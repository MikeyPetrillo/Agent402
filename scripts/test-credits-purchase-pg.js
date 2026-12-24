#!/usr/bin/env node
// The purchase records of a credits top-up paid from a wallet on a REAL
// Postgres (src/credits-purchase.js createPgPurchaseStore): the conditional
// insert that makes one writer per purchase, the conditional move between
// states, the sweep's read of open rows only, the counts, the 12-month totals
// by billing place and the retention delete. Every answer is compared with
// the memory store's on the same rows, so the two stores cannot drift.
// Requires STATE_DATABASE_URL (under CI a missing one fails).
import "./lib/own-stats.js"; // a stats store of this suite's own; the state database stays as exported
import { requireTestPg } from "./lib/test-pg.js";

requireTestPg({ label: "test-credits-purchase-pg" });
process.env.OFFLINE_STORES_KEEP = "STATE_DATABASE_URL";
await import("./lib/offline-stores.js");
const sdb = await import("../src/state-db.js");
const P = await import("../src/credits-purchase.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const byKey = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const sortTally = (t) => [...t].sort((a, b) => `${a.country}|${a.state}`.localeCompare(`${b.country}|${b.state}`));
const TX = (n) => `0x${String(n).padStart(2, "0").repeat(32)}`;

try {
  await sdb.stateQuery("SELECT 1");
  ok(typeof sdb.stateStoresReady !== "function" || (await sdb.stateStoresReady().catch(() => true)) !== false, "the state database is ready");
  const pg = P.createPgPurchaseStore(), other = P.createPgPurchaseStore(), mem = P.createMemoryPurchaseStore();
  const both = async (fn) => [await fn(pg), await fn(mem)];
  const now = Date.now();
  const base = (o) => ({ state: "settling", keyId: "aaaaaaaaaaaa", pack: "credits-10", cents: 1000, payer: "0x1111111111111111111111111111111111111111", tx: TX(1), createdAt: now, credential: "Payment abc", ...o });

  // ---- insert: one writer per id ----
  let [a, b] = await both((s) => s.insert("cp_1", base({})));
  ok(a === true && b === true, "a new purchase is written");
  [a, b] = await both((s) => s.insert("cp_1", base({ cents: 9999 })));
  ok(a === false && b === false, "a second insert under the same id writes nothing");
  const raced = await Promise.all([pg.insert("cp_race", base({ n: 1 })), other.insert("cp_race", base({ n: 2 })), pg.insert("cp_race", base({ n: 3 })), other.insert("cp_race", base({ n: 4 }))]);
  ok(raced.filter(Boolean).length === 1, `of four concurrent inserts from two stores exactly one wins (${raced.join(",")})`);
  await mem.insert("cp_race", base({ n: 1 }));
  const got = await pg.get("cp_1");
  ok(got && got.id === "cp_1" && got.cents === 1000 && got.state === "settling" && (await pg.get("cp_none")) === null, "a row reads back with its id, and an unknown id reads null");

  // ---- move: only from a named state; a null in the patch removes the field ----
  [a, b] = await both((s) => s.move("cp_1", ["settled"], { state: "credited" }));
  ok(a === null && b === null, "a move from a state the row is not in changes nothing");
  [a, b] = await both((s) => s.move("cp_1", ["settling"], { state: "settled", settledAt: now, landedAtomic: "10000000" }));
  ok(a?.state === "settled" && b?.state === "settled" && a.landedAtomic === "10000000", "a move from the row's state applies the patch and returns the row");
  [a, b] = await both((s) => s.move("cp_1", ["settled"], { state: "credited", creditedAt: now, credential: null, billingCountry: "US", billingState: "CA", flags: [] }));
  ok(a?.state === "credited" && !("credential" in a) && (b.credential == null), "a null in the patch drops the stored credential");
  const moves = await Promise.all([pg.move("cp_race", ["settling"], { state: "settled", by: 1 }), other.move("cp_race", ["settling"], { state: "settled", by: 2 }), pg.move("cp_race", ["settling"], { state: "settled", by: 3 })]);
  ok(moves.filter(Boolean).length === 1, `of three concurrent moves out of one state exactly one wins (${moves.map((m) => (m ? m.by : "-")).join(",")})`);
  await mem.move("cp_race", ["settling"], { state: "settled", by: 1 });

  // ---- a set of rows in every state, in both stores ----
  const rows = {
    cp_2: base({ state: "credited", creditedAt: now - 1000, billingCountry: "US", billingState: "CA", cents: 5000, flags: ["request-region-ny"], credential: undefined }),
    cp_3: base({ state: "credited", creditedAt: now - 2000, billingCountry: "US", billingState: "NC", cents: 200, flags: [], credential: undefined }),
    cp_4: base({ state: "credited", creditedAt: now - 3000, billingCountry: "DE", billingState: null, cents: 10000, flags: ["request-country-eu-uk"], credential: undefined }),
    cp_own: base({ state: "credited", creditedAt: now - 3000, billingCountry: "US", billingState: "CA", cents: 200, own: true, flags: [], credential: undefined }),
    cp_old: base({ state: "credited", creditedAt: now - 400 * 86_400_000, billingCountry: "US", billingState: "CA", cents: 10000, flags: [], credential: undefined }),
    cp_f1: base({ state: "failed", charged: false, released: true }),
    cp_f2: base({ state: "failed", charged: false, released: false }),
    cp_o1: base({ state: "refund_owed", owedBooked: true }),
    cp_o2: base({ state: "refund_owed" }),
    cp_b: base({ state: "blocked" }),
    cp_s: base({ state: "settling", validUntil: now + 1000 }),
    cx_w: base({ kind: "watch", state: "watching", purchase: "cp_f1" }),
    cx_g: base({ kind: "watch", state: "gone", purchase: "cp_f1" }),
    cx_p: base({ kind: "push", state: "refund_owed", owedBooked: true, landedAtomic: "7000000" }),
  };
  for (const [id, row] of Object.entries(rows)) { await pg.insert(id, row); await mem.insert(id, row); }

  // ---- list and listOpen ----
  [a, b] = await both(async (s) => (await s.list(["credited"])).map((r) => r.id).sort());
  ok(same(a, b) && a.includes("cp_1") && a.includes("cp_2") && !a.includes("cp_f1"), `list reads the rows in the named states (${a.length})`);
  [a, b] = await both(async (s) => (await s.listOpen()).map((r) => r.id).sort());
  ok(same(a, b), `the sweep's read agrees between the stores (${a.join(",")})`);
  ok(same(a, ["cp_f2", "cp_o2", "cp_race", "cp_s", "cx_w"]), "and holds only rows with work left: settling, settled, watching, an owed row not booked, a failed row whose room is not released");

  // ---- counts ----
  [a, b] = await both(async (s) => byKey(await s.countByState()));
  ok(same(a, b) && a["purchase:credited"] === 6 && a["watch:watching"] === 1 && a["push:refund_owed"] === 1 && a["purchase:blocked"] === 1, `counts by kind and state agree (${JSON.stringify(a)})`);

  // ---- the 12-month totals by billing place ----
  [a, b] = await both(async (s) => sortTally(await s.tally(now - 365 * 86_400_000)));
  ok(same(a, b), `the totals agree between the stores (${JSON.stringify(a)})`);
  const ca = a.find((x) => x.country === "US" && x.state === "CA"), de = a.find((x) => x.country === "DE");
  ok(ca && ca.cents === 6000 && ca.n === 2 && ca.flagged === 1, `California counts the two purchases inside the year, never our own key's nor one older than a year (${JSON.stringify(ca)})`);
  ok(de && de.cents === 10000 && de.state === null && de.flagged === 1 && a.find((x) => x.state === "NC")?.cents === 200, "a country with no state and another state are their own lines");
  [a, b] = await both(async (s) => sortTally(await s.tally(0)));
  ok(same(a, b) && a.find((x) => x.state === "CA").cents === 16000, "with no start the older purchase is counted too");

  // ---- the retention delete ----
  const future = now + 60_000;
  [a, b] = await both((s) => s.prune(now - 86_400_000, { apply: false }));
  ok(a === 0 && b === 0, "nothing just written is past a cutoff a day back");
  const dry = await pg.prune(future, { apply: false });
  const before = (await pg.countByState());
  ok(dry === 10 && same(byKey(await pg.countByState()), byKey(before)), `a dry run counts the rows at an end and removes none (${dry})`);
  const memDry = await mem.prune(future, { apply: false });
  ok(memDry === dry, `the memory store counts the same rows (${memDry})`);
  const removed = await pg.prune(future, { apply: true });
  await mem.prune(future, { apply: true });
  [a, b] = await both(async (s) => byKey(await s.countByState()));
  ok(removed === dry && same(a, b), `applied, the same rows go from both stores (${JSON.stringify(a)})`);
  const left = (await pg.list(["settling", "settled", "credited", "failed", "refund_owed", "blocked", "watching", "gone"])).map((r) => r.id).sort();
  ok(same(left, ["cp_b", "cp_f2", "cp_o2", "cp_race", "cp_s", "cx_w"]), `what stays: every open row, and the blocked one whatever its age (${left.join(",")})`);

  // ---- the retention pass's part, on the database ----
  const part = await P.prunePurchaseRecords(pg, { apply: true });
  ok(part.due === 0 && part.removed === 0, "the retention pass finds nothing past 10 years among rows written today");
  ok(same(P.PURCHASE_STATES, ["settling", "settled", "credited", "failed", "refund_owed", "blocked"]) && P.PURCHASE_RETENTION_YEARS === 10, "the states and the retention period are the ones this suite walks");
} finally {
  try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`); } catch { /* best effort */ }
  sdb.stopLeases?.();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

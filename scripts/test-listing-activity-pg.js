// The seller activity totals on a REAL Postgres (src/listing-activity.js): two
// servers add to one row and neither loses the other's, a batch whose answer
// was lost lands once when it is sent again, a new process reads what the last
// one stored, the table holds a seller, a day and totals alone, and old days
// are deleted. Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-listing-activity-pg" });

const sdb = await import("../src/state-db.js");
const { createListingActivity, KEEP_DAYS } = await import("../src/listing-activity.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 28, 12), A = "https://a.example", B = "https://b.example";
const TABLE = `${sdb.stateDbSchema()}.listing_activity`;
let t = NOW;
const make = (over = {}) => createListingActivity({ env: {}, pg: true, now: () => t, log: () => {}, viewsCounted: () => true, aloneOnHost: () => true, ...over });
let ip = 0;
const see = (x, ...s) => x.noteShown(s.map((seller) => ({ seller })), { asked: "secret words", ua: "acme-agent/1.0", address: `192.0.2.${ip++}` });
const sql = async (q, p) => (await sdb.stateQuery(q, p)).rows;
const shown = async (x, s) => (await x.view(s)).shown.count;
try {
  await sdb.stateDb();
  const one = make(), two = make();
  await Promise.all([one.flush(), two.flush()]);
  ok((await sql(`SELECT seller FROM ${TABLE} WHERE seller LIKE '*since:%'`)).length === 3, "two servers starting at once write each starting day once");
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 20; i++) { see(one, A, B); see(two, B, A); }
    await Promise.all([one.flush(), two.flush()]);
  }
  ok(await shown(one, A) === 400 && await shown(two, B) === 400, "two servers adding to the same rows at once lose nothing");
  ok((await sql(`SELECT 1 FROM ${TABLE} WHERE seller = $1`, [A])).length === 1, "one row a seller and day, however many answers");
  ok(await shown(make(), A) === 400, "a new process reads what the last ones stored");

  // The database takes the batch and its answer is lost: sent again, it must not count twice.
  const lost = make(); await lost.flush();
  see(lost, A);
  const proto = (await import("pg")).default.Client.prototype, real = proto.query;
  let cut = 0;
  proto.query = function (...a) {
    const out = real.apply(this, a);
    if (!/WITH turn/.test(String(a[0]?.text ?? a[0])) || cut >= 2 || typeof out?.then !== "function") return out;
    cut++; // the statement and its one retry both land, and neither answer arrives
    return out.then(() => { throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" }); });
  };
  const first = await lost.flush();
  see(lost, A); // counted while the batch waits
  for (let i = 0; i < 4 && !(await lost.flush()); i++);
  await lost.flush(); proto.query = real;
  ok(cut === 2 && first === false && await shown(lost, A) === 402, `a batch that landed with its answer lost counts once when sent again (cut ${cut}, first flush ${first}, ${await shown(lost, A)})`);

  // The weekly note's window (between): whole days, both ends included, none outside.
  {
    const today = new Date(NOW).toISOString().slice(0, 10), next = new Date(NOW + DAY).toISOString().slice(0, 10), was = new Date(NOW - DAY).toISOString().slice(0, 10);
    const w = await make().between(A, { from: next, to: next }), none = await make().between(A, { from: was, to: was }), day = await make().between(A, { from: today, to: today });
    ok(w.shown.state === "counted" && w.shown.count === 0 && none.shown.state === "partial" && day.shown.state === "partial", `a window reads its own days alone, and a day before counting was whole gives no number (${JSON.stringify([w.shown, none.shown, day.shown])})`);
  }
  const all = await sql(`SELECT * FROM ${TABLE}`);
  ok(Object.keys(all[0]).sort().join() === "day,opened,seller,shown" && !/192\.0\.2|secret|acme/.test(JSON.stringify(all)), "the table holds a seller, a day and two totals: no caller, no words");
  ok(all.every((r) => [A, B].includes(r.seller) || /^\*(since:(shown|opened|bought)|writer:[0-9a-f-]{36})$/.test(r.seller)), "its other rows are the starting days and each process's last write number");
  t = NOW + (KEEP_DAYS + 1) * DAY;
  await make().flush();
  const left = await sql(`SELECT seller FROM ${TABLE}`);
  ok(left.length === 3 && left.every((r) => r.seller.startsWith("*since:")), `days past the kept days are deleted, the starting days stay (${left.length})`);

  // About as many sellers as the index holds, in one write.
  const big = make();
  for (let i = 0; i < 13_000; i += 100) see(big, ...Array.from({ length: 100 }, (_, k) => `https://s${i + k}.example`));
  const at = performance.now(); const wrote = await big.flush(), ms = performance.now() - at;
  ok(wrote && (await sql(`SELECT count(*)::int AS n FROM ${TABLE} WHERE seller LIKE 'https%'`))[0].n === 13_000 && ms < 5_000, `13,000 sellers land in one write (${Math.round(ms)} ms)`);
} catch (e) { ok(false, `failed: ${String(e?.stack || e).slice(0, 500)}`); } finally {
  await sdb.__dropStateSchema().catch(() => {}); await sdb.closeStateDb().catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

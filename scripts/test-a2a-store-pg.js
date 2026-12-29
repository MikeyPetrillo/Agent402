// The A2A tasks in the shared database (src/a2a-store.js), as two replicas see
// them: a task one made is read, listed, canceled and paid for at the other, one
// replica wins the move out of the waiting state, the input leaves with it, an
// expired row is deleted, and the nightly backup leaves the rows out.
//   STATE_DATABASE_URL=postgres://... node scripts/test-a2a-store-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { requireTestPg } from "./lib/test-pg.js";
import { waitUntil } from "./lib/wait-until.js";
const { schema } = requireTestPg({ label: "test-a2a-store-pg" });
const sdb = await import("../src/state-db.js");
const { stageStateTable } = await import("../src/backup.js");
const DIR = mkdtempSync(join(tmpdir(), "a2a-store-"));
const { createA2aStore, sharedTaskBodies, newTaskId, newContextId, WAITING, WORKING, A2A_SWEEP_SQL, A2A_INDEXES } = await import("../src/a2a-store.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
let t = Date.now();
const bodies = sharedTaskBodies(sdb);
const one = createA2aStore({ shared: sharedTaskBodies(sdb), now: () => t }), two = createA2aStore({ shared: sharedTaskBodies(sdb), now: () => t });
const contextId = newContextId();
const rec = (extra = {}) => ({ id: newTaskId(contextId), contextId, tool: "csv-to-json", state: WAITING, input: { q: "private words" }, at: t, expiresAt: t + 1_800_000, ...extra });
const rows = async (id) => (await sdb.stateQuery(`SELECT body::text AS b FROM ${sdb.stateDbSchema()}.records WHERE collection = 'a2a-tasks' AND id = $1`, [id])).rows;
try {
  const r = rec();
  ok(await one.put(r, { who: "203.0.113.9" }) !== false && (await two.get(r.id))?.input.q === "private words", "a task one replica made is read at the other");
  ok(!/203\.0\.113\.9/.test((await rows(r.id))[0].b), "its row holds no caller address");
  ok((await two.list(contextId)).some((x) => x.id === r.id) && !(await two.list(newContextId())).length, "it is listed for its context, and for no other");
  const wins = (await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? one : two).leaveWaiting(r.id, { state: WORKING })))).filter(Boolean);
  ok(wins.length === 1 && wins[0].input.q === "private words", `of eight payments at two replicas one takes the task and its input (${wins.length})`);
  const after = (await rows(r.id))[0].b;
  ok(!after.includes("private words") && JSON.parse(after).state === WORKING, "the input left the row as the task left the wait");
  const odd = rec({ state: "TASK_STATE_COMPLETED", input: undefined, artifacts: [{ artifactId: "result", parts: [{ text: "'; DROP TABLE x; -- \u0000 \ud800" }] }] });
  const kept = await one.put(odd, { who: "a" }).catch(() => "threw");
  ok(kept !== "threw" && Boolean(await two.get(odd.id)) === (kept !== false), `a result jsonb cannot hold is reported as not kept, and one it can is read back (${kept})`);
  // Found by the message that made it, at any replica, however many tasks its context holds.
  {
    const mine = rec({ state: "TASK_STATE_COMPLETED", input: undefined, sentAs: ["name-1", "name-2"] });
    await one.put(mine, { who: "a", paid: true });
    for (let i = 0; i < 25; i++) await one.put(rec({ state: "TASK_STATE_COMPLETED", input: undefined, sentAs: [`other-${i}`] }), { who: "a", paid: true });
    const by = async (c, names) => (await two.sentAs(c, names)).map((x) => x.id).join();
    ok(await by([newContextId(), contextId], ["name-2"]) === mine.id && await by([contextId], ["x", "name-1"]) === mine.id, "a task is found at the other replica by either name of its message");
    ok(await by([contextId], ["name-3"]) === "" && await by([newContextId()], ["name-1"]) === "", "...and not by another name, nor under another context");
  }
  // A replica that still holds a task as waiting drops it for room, after the other ran and was paid for it.
  {
    const caps = { shared: sharedTaskBodies(sdb), now: () => t, maxTasks: 20, callerTasks: 1, callerPaidTasks: 1 };
    const stale = createA2aStore(caps), payer = createA2aStore(caps);
    const paidFor = rec(), unpaid = rec(), result = { state: "TASK_STATE_COMPLETED", input: undefined, paid: true, artifacts: [{ artifactId: "result", parts: [{ text: "paid for" }] }] };
    await stale.put(paidFor, { who: "a" });
    await payer.leaveWaiting(paidFor.id, { state: WORKING });
    await payer.put({ ...paidFor, ...result }, { who: "a", paid: true });
    stale.admit("a", { id: "next" })();
    await stale.put(unpaid, { who: "a" });
    stale.admit("a", { id: "next" })();
    const left = async () => [(await rows(paidFor.id)).length, (await rows(unpaid.id)).length].join();
    await waitUntil(async () => await left() === "1,0", { stepMs: 25 });
    ok(await left() === "1,0" && (await payer.get(paidFor.id)).artifacts[0].parts[0].text === "paid for", `a stale waiting state never deletes the paid result another replica wrote, and a task still waiting is deleted (${await left()})`);
    const refused = (st) => { try { st.admit("a", { id: "more", paying: true })(); return null; } catch (e) { return [e.reason, e.retryAfter]; } };
    ok(String(refused(payer)) === "paid,1800" && (await rows(paidFor.id)).length === 1, `a paid result is kept for its whole time, and past the paid share the next paid call is refused with that time (${refused(payer)})`);
    stale.stop(); payer.stop();
    // A database that does not take the write: the paid result is in this process only, and has no row to be read from.
    const down = { ...sharedTaskBodies(sdb), put: async () => { throw new Error("write failed"); } };
    const alone = createA2aStore({ ...caps, shared: down, log: () => {} }), only = rec({ ...result });
    await alone.put(only, { who: "a", paid: true });
    ok(refused(alone)?.[0] === "paid" && (await alone.get(only.id))?.artifacts[0].parts[0].text === "paid for", "a paid result the database did not take is kept here");
    alone.stop();
    // ...within what this process may hold, whatever the database's own share is.
    const tight = createA2aStore({ shared: down, now: () => t, maxBytes: 3000, callerBytes: 3000, log: () => {} }), big = () => rec({ ...result, artifacts: [{ artifactId: "result", parts: [{ text: "x".repeat(1000) }] }] });
    const took = []; for (let i = 0; i < 6; i++) took.push(await tight.put(big(), { who: `t${i}`, paid: true }));
    ok(took.join() === "true,true,false,false,false,false" && tight.figures().held <= 3000 && refused(tight)?.[0] === "server", `...while they fit its memory (${took}; ${tight.figures().held} bytes)`);
    tight.stop();
  }
  const gz = join(DIR, "records.ndjson.gz");
  await sdb.records.put("other", "x1", { a: 1 });
  const n = await stageStateTable("records", gz);
  const staged = gunzipSync(readFileSync(gz)).toString("utf8");
  ok(n === 1 && staged.includes('"other"') && !staged.includes("a2a-tasks"), `the nightly backup stages the table's other rows and none of these (${n})`);
  t += 1_800_001;
  ok(!(await two.get(r.id)), "an expired task reads as gone at once");
  const lost = rec({ expiresAt: Date.now() - 1 }), live = rec({ expiresAt: Date.now() + 60_000 });
  await bodies.put(lost); await bodies.put(live); await bodies.sweep();
  ok((await rows(lost.id)).length === 0 && (await rows(live.id)).length === 1, "a row whose replica is gone is deleted once its time is up, and a live one stays");
  // The sweep reads the expired rows by an index, not every task.
  {
    const s = sdb.stateDbSchema(), ix = A2A_INDEXES[0].name, now = Date.now();
    await sdb.stateQuery(`INSERT INTO ${s}.records (collection, id, body)
      SELECT 'a2a-tasks', md5(g::text) || md5((g + 1)::text), jsonb_build_object('state', 'x', 'expiresAt', $1::bigint + CASE WHEN g <= 5 THEN -1000 ELSE 600000 + g END, 'pad', repeat('p', 200)) FROM generate_series(1, 5000) g`, [now]);
    const plan = async () => {
      await sdb.stateQuery(`ANALYZE ${s}.records`);
      return (await sdb.stateQuery(`EXPLAIN ${A2A_SWEEP_SQL(`${s}.records`)}`, [now])).rows.map((r) => r["QUERY PLAN"]).join(" | ");
    };
    const before = await plan();
    ok(!before.includes(ix), `control: with no index the sweep reads the collection (${before})`);
    // A build that failed leaves an invalid index; the store's own sweep repairs it.
    await sdb.stateStatementOutsideTx(`CREATE UNIQUE INDEX CONCURRENTLY ${ix} ON ${s}.records ((body->>'state')) WHERE collection = 'a2a-tasks'`).catch(() => {});
    await one.sweepShared();
    const with_ = await plan();
    ok(with_.includes(ix), `the sweep's own statement reads the index (${with_})`);
    const n = async () => Number((await sdb.stateQuery(`SELECT count(*) AS n FROM ${s}.records WHERE collection = 'a2a-tasks' AND body->>'state' = 'x'`)).rows[0].n);
    ok(await n() === 4995, `the expired rows are gone and every live one stays (${await n()} of 5000)`);
    const again = await sharedTaskBodies(sdb).ensureIndexes({ log: () => {} });
    ok(again.ran === true && again.result.built.length === 0, `a second build finds it there (${JSON.stringify(again)})`);
  }
} catch (e) { ok(false, e?.stack || String(e)); }
one.stop(); two.stop();
await sdb.__dropStateSchema(); await sdb.closeStateDb();
rmSync(DIR, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed (${schema})`);
process.exit(fail ? 1 : 0);

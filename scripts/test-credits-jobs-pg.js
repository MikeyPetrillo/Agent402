// A long tool paid from credits (src/credits-jobs.js) whose process dies while
// its debit is on its way, on a REAL Postgres: a child process runs the job
// through the real gate and loopback, a trigger holds its settling UPDATE open,
// and the child is killed there.
//  - the next process ends the run's hold before it words the job, so a page
//    that says no charge is on the books stays true: no later sweep debits it;
//  - a hold the sweep debited first (the service was down past the window) books
//    its sale under the run's key, so the job reads as charged and is owed.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireTestPg } from "./lib/test-pg.js";
import { waitUntil } from "./lib/wait-until.js";

const CHILD = process.argv[2] === "child";
if (!CHILD) requireTestPg({ label: "test-credits-jobs-pg" });
const DIR = CHILD ? process.env.JOBS_TEST_DIR : mkdtempSync(join(tmpdir(), "credits-jobs-pg-"));
process.env.REFUND_DB_DIR = DIR;
const sdb = await import("../src/state-db.js");
const { createCredits } = await import("../src/credits.js");
const { createTaskStore } = await import("../src/mcp-tasks.js");
const { createCreditsJobs, creditsRunChargeOf } = await import("../src/credits-jobs.js");
const { recordSale } = await import("../src/sales-ledger.js");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stripe = { checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: null }, metadata: { credits_pack: "credits-20" } }) } } };
const credits = createCredits({
  stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "credits"), log: () => {},
  // The sale as src/server.js books it.
  onDebit: ({ slug, priceUsd, keyId, via, runKey = null }) => recordSale({ slug, priceUsd, runKey, rail: "credits", network: "stripe", payer: keyId, tx: null, wire: "credits", via, creditsKey: keyId }),
});
await credits.ready();

if (CHILD) {
  const { default: express } = await import("express");
  const loop = await import("../src/mcp-loopback.js");
  const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
  const { saleRunKeyOf } = await import("../src/sale-path.js");
  const app = express();
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  app.use(express.json(), loop.stripMcpMarker, credits.gate(() => ({ priceUsd: 0.25, slug: "slow-video" }), { settleBeforeEnd: () => true, grantOf: loop.loopbackGrantOf, onCharge: loop.noteGrantCharge, onHold: loop.noteGrantHold, voidedOf: loop.grantCallVoided, runKeyOf: saleRunKeyOf }));
  app.use(async (_req, res) => { await wait(600); res.json({ text: "done" }); });
  const store = createTaskStore({ dir: join(DIR, "jobs"), label: "jobs", log: () => {} });
  await store.ready();
  const jobs = createCreditsJobs({ store: () => store, loopback: createMcpMppLoopback({ port: server.address().port }), baseUrl: "https://agent402.tools", refusalWaitMs: 50, log: () => {} });
  const out = await jobs.start({ def: { slug: "slow-video", name: "Slow video", route: "POST /api/slow-video" }, params: {}, ip: "127.0.0.1", grant: { id: "g", keyId: process.env.JOBS_TEST_KEY, capUsd: 20 } });
  process.send({ taskId: out.rec.taskId });
} else {
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
  const T = `${sdb.stateDbSchema()}.records`;
  const K = await credits.claim("cs_one");
  const row = async () => (await sdb.stateQuery(`SELECT body FROM ${T} WHERE collection = 'credits' AND body->>'keyId' = $1`, [K.keyId])).rows[0].body;

  /** A run whose process is killed with its debit on the way; answers its task id. */
  async function killedMidDebit() {
    const child = fork(fileURLToPath(import.meta.url), ["child"], { env: { ...process.env, JOBS_TEST_DIR: DIR, JOBS_TEST_KEY: K.keyId } });
    const taskId = await new Promise((resolve, reject) => { child.once("message", (m) => resolve(m.taskId)); child.once("exit", (c) => reject(new Error(`child ended early (${c})`))); });
    await sdb.stateQuery(`CREATE OR REPLACE FUNCTION ${sdb.stateDbSchema()}.hold_debit() RETURNS trigger AS $$ BEGIN IF (NEW.body->>'spentMicro')::bigint > (OLD.body->>'spentMicro')::bigint THEN PERFORM pg_sleep(60); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await sdb.stateQuery(`CREATE TRIGGER hold_debit BEFORE UPDATE ON ${T} FOR EACH ROW WHEN (NEW.collection = 'credits') EXECUTE FUNCTION ${sdb.stateDbSchema()}.hold_debit()`);
    const sleeping = async () => (await sdb.stateQuery("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'")).rows;
    let pids = [];
    await waitUntil(async () => (pids = await sleeping()).length > 0, { stepMs: 50 });
    const marked = Object.values((await row()).holds || {}).some((h) => h.s);
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await gone;
    for (const { pid } of pids) await sdb.stateQuery("SELECT pg_terminate_backend($1)", [pid]);
    await wait(200);
    await sdb.stateQuery(`DROP TRIGGER hold_debit ON ${T}`);
    await sdb.stateQuery(`DELETE FROM ${sdb.stateDbSchema()}.leases`); // the dead process's lease, lapsed
    const r = await row();
    // Its answer had not left, so its hold says nothing is due.
    ok(!marked && pids.length === 1 && r.spentMicro === 0 && r.heldMicro === 250_000, `a process died with its debit on the way (held ${r.heldMicro}, marked ${marked})`);
    return taskId;
  }
  const owed = [];
  // The next process's job store (a boot of its own), as src/server.js makes it.
  const nextBoot = async (n) => { const s = createTaskStore({ dir: join(DIR, "jobs"), label: "jobs", log: () => {}, bootId: `boot-${n}`, chargeOf: creditsRunChargeOf(credits), onChargedFailure: (d) => owed.push(d) }); await s.ready(); return s; };
  try {
    {
      // The sweep alone, as on a short call: nothing was delivered, nothing is taken.
      await killedMidDebit();
      process.env.CREDITS_ABANDONED_HOLD_MS = "1";
      await wait(20);
      await credits.sweepAbandonedHolds();
      delete process.env.CREDITS_ABANDONED_HOLD_MS;
      const r = await row();
      ok(r.spentMicro === 0 && r.heldMicro === 0 && r.balanceMicro === 20_000_000, `an answer that never left is not debited by the sweep (spent ${r.spentMicro})`);
    }
    {
      const id = await killedMidDebit();
      const rec = await (await nextBoot(1)).get(id);
      const says = rec.statusMessage || "";
      process.env.CREDITS_ABANDONED_HOLD_MS = "1";
      await wait(20);
      await credits.sweepAbandonedHolds();
      delete process.env.CREDITS_ABANDONED_HOLD_MS;
      const r = await row();
      ok(rec.status === "failed" && /No charge for it is on our books/.test(says) && r.spentMicro === 0 && r.heldMicro === 0 && r.balanceMicro === 20_000_000 && owed.length === 0, `the page says no charge is on the books, and no later sweep debits the run (spent ${r.spentMicro}, held ${r.heldMicro}: "${says.slice(0, 90)}")`);
    }
    {
      const id = await killedMidDebit();
      // An answer that left ahead of a slow debit marks its hold (src/credits.js).
      await sdb.stateQuery(`UPDATE ${T} SET body = jsonb_set(body, '{holds}', (SELECT jsonb_object_agg(k, v || '{"s":{"m":250000,"slug":"slow-video"}}') FROM jsonb_each(body->'holds') AS h(k, v))) WHERE collection = 'credits' AND body->>'keyId' = $1`, [K.keyId]);
      process.env.CREDITS_ABANDONED_HOLD_MS = "1";
      await wait(20);
      await credits.sweepAbandonedHolds();
      delete process.env.CREDITS_ABANDONED_HOLD_MS;
      const r = await row();
      ok(r.spentMicro === 250_000 && r.heldMicro === 0, "a hold the sweep reached first is debited");
      const rec = await (await nextBoot(2)).get(id);
      ok(/payment settled before the restart/.test(rec.statusMessage || "") && owed.length === 1 && owed[0].priceUsd === 0.25 && owed[0].receipt.payer === K.keyId, `then the page says it was charged, and it is owed (${JSON.stringify(owed)}: "${(rec.statusMessage || "").slice(0, 110)}")`);
    }
  } catch (e) { fail++; console.error(`FAIL - threw: ${e?.stack || e}`); }
  await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

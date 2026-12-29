// Two prepaid balances combined into one on a REAL Postgres (src/credits.js
// combineBalances): both rows move in one transaction, locked in one order, so
// two containers, a double press, opposite requests and a call racing it leave
// the money in one place; a write that fails half way leaves both balances as
// they were; the claim index and the mirrored files follow. The shared cases
// are scripts/lib/credits-combine-cases.js.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { combineCases, stripeStub, EMAIL } from "./lib/credits-combine-cases.js";
requireTestPg({ label: "test-credits-combine-pg" });
process.env.CREDITS_SALES = "on";
looseCreditsChecks();
const sdb = await import("../src/state-db.js");
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "credits-combine-pg-"));
const clock = { at: Date.parse("2026-12-01T12:00:00Z") };
const S = stripeStub(CREDIT_PACKS);
const keepAlive = setInterval(() => {}, 1000);
const T = () => `${sdb.stateDbSchema()}.records`;
const rowRec = async (hash) => (await sdb.stateQuery(`SELECT body FROM ${T()} WHERE collection = 'credits' AND id = $1`, [`k_${hash}`])).rows[0]?.body ?? null;
const open = async (hooks = {}) => { const c = createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock.at, ...hooks }); await c.ready(); return c; };

try {
  const { cr, buy, bal } = await combineCases({ open, ok, clock, S, readRec: async (_c, key) => rowRec(hashKey(key)), ended: "pg" });
  ok(cr.backend === "pg", "the store is on the database");
  const A = await buy("credits-20"), B = await buy("credits-20");
  // A stop between the two writes: the second row's update fails.
  await sdb.stateQuery(`CREATE FUNCTION ${sdb.stateDbSchema()}.no_combine() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.body ? 'combinedInto' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`);
  await sdb.stateQuery(`CREATE TRIGGER no_combine BEFORE UPDATE ON ${T()} FOR EACH ROW EXECUTE FUNCTION ${sdb.stateDbSchema()}.no_combine()`);
  let threw = false;
  try { await cr.combineBalances(A.keyId, B.keyId, EMAIL); } catch { threw = true; }
  ok(threw && await bal(A) === 20 && await bal(B) === 20 && (await cr.authorize(B.key, 0.01)).ok, "a write that fails half way rolls both back: both keys still pay");
  await sdb.stateQuery(`DROP TRIGGER no_combine ON ${T()}`);
  const h = (await rowRec(hashKey(B.key))).holds; // the call just authorized is still running
  ok(Object.keys(h).length === 1 && (await cr.combineBalances(A.keyId, B.keyId, EMAIL)).status === "in_flight", "the retry is refused while that call runs");
  await cr.release(hashKey(B.key), 10_000, Object.keys(h)[0]);
  ok((await cr.combineBalances(A.keyId, B.keyId, EMAIL)).status === "combined" && await bal(A) === 40, "then it goes through");
  const file = (k) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(k)}.json`), "utf8"));
  const idx = (await sdb.stateQuery(`SELECT body FROM ${T()} WHERE collection = 'credits' AND id = '_sessions'`)).rows[0].body;
  ok(file(A.key).balanceMicro === 40_000_000 && file(B.key).balanceMicro === 0 && file(B.key).disabled === true, "the mirrored files a rollback reads hold the money once, and the old key is off in them");
  ok(idx[B.id] === hashKey(A.key), "the claim index follows the purchase");
} catch (e) { fail++; console.error(`FAIL - threw: ${e.stack}`); }
clearInterval(keepAlive);
rmSync(DIR, { recursive: true, force: true });
await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

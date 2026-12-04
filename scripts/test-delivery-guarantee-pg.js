// The delivery guarantee's limits (src/delivery-guarantee.js) on the state
// database: the same cases as the file store (scripts/lib/delivery-guarantee-cases.js),
// several processes sharing one row included. Requires STATE_DATABASE_URL (CI
// fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
requireTestPg({ label: "test-delivery-guarantee-pg" });
const TMP = mkdtempSync(join(tmpdir(), "guarantee-pg-"));
for (const k of Object.keys(process.env)) if (k.startsWith("DELIVERY_GUARANTEE")) delete process.env[k];
// The directory is absent: the row alone keeps the record.
Object.assign(process.env, { HANGUP_FORGIVE_SALT: "guarantee-test", DELIVERY_GUARANTEE: "on", DELIVERY_GUARANTEE_FILE: join(TMP, "absent", "delivery-guarantee.json") });
const { stateQuery, stateDbSchema, documents, __dropStateSchema, closeStateDb } = await import("../src/state-db.js");
const { runGuaranteeStoreCases } = await import("./lib/delivery-guarantee-cases.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
try {
  await documents.get("delivery-guarantee.json"); // the schema
  await runGuaranteeStoreCases({ ok, clear: () => stateQuery(`DELETE FROM ${stateDbSchema()}.documents WHERE name = $1`, ["delivery-guarantee.json"]) });
  const row = await documents.get("delivery-guarantee.json");
  ok(row?.version > 1 && Array.isArray(row.body.rows), "the record is one row of the state database");
} catch (e) { fail++; console.error("FAIL -", e); }
await __dropStateSchema().catch(() => {});
await closeStateDb().catch(() => {});
rmSync(TMP, { recursive: true, force: true });
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

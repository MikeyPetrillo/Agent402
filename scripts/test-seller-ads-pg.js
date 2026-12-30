// Seller ads on a REAL Postgres: the ads' whole store (src/seller-ads.js) and
// the days its switches moved (src/legal-switch-days.js), driven by the suites
// that drive them in memory. A jsonb column gives an object's fields back in another order than
// they were written, and every read is a copy, so the code of a mailed refund
// (mail, check, send, used again, changed since), the disputes and the
// refunds are proven here on the store the server runs on. Each suite runs in
// a process and a schema of its own; that it wrote its documents there is
// checked, so a suite that fell back to memory fails.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { requireTestPg } from "./lib/test-pg.js";

const { url } = requireTestPg({ label: "test-seller-ads-pg" });
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
// Reads and drops the schema a suite used, in a process of its own (the state database's schema is fixed per process).
const COUNT = 'const d = await import("../src/state-db.js"); const n = await d.stateQuery("SELECT count(*)::int AS n FROM " + d.stateDbSchema() + ".documents").then((r) => r.rows[0].n, () => 0); await d.__dropStateSchema(); await d.closeStateDb(); console.log("documents " + n); process.exit(0);';
const cwd = fileURLToPath(new URL(".", import.meta.url));
for (const [file, least, docs] of [["test-seller-ads-usdc.js", 485, 50], ["test-seller-ads.js", 480, 50], ["test-seller-ads-failed-payment.js", 50, 5], ["test-legal-dates.js", 250, 1]]) {
  const env = { ...process.env, STATE_DATABASE_URL: url, STATE_DB_SCHEMA: `t_${randomBytes(5).toString("hex")}`, OFFLINE_STORES_KEEP: "STATE_DATABASE_URL", AGENT402_DATA_DIR: "" };
  const r = spawnSync(process.execPath, [file], { cwd, env, encoding: "utf8", timeout: 420_000, maxBuffer: 1 << 26 });
  const out = `${r.stdout || ""}\n${r.stderr || ""}`, passed = Number(/(\d+) passed, 0 failed/.exec(out)?.[1] || 0);
  for (const l of out.split("\n").filter((x) => /^FAIL|^\w*Error:/.test(x)).slice(0, 20)) console.error(`  ${file}: ${l.slice(0, 300)}`);
  ok(r.status === 0 && passed >= least, `${file} passes on Postgres (${passed} checks, exit ${r.status ?? r.signal})`);
  const n = Number(/documents (\d+)/.exec(spawnSync(process.execPath, ["--input-type=module", "-e", COUNT], { cwd, env: { ...env, OFFLINE_STORES_KEEP: "" }, encoding: "utf8", timeout: 60_000 }).stdout)?.[1] || 0);
  ok(n >= docs, `...and wrote its documents there (${n})`);
}
console.log(`\ntest-seller-ads-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

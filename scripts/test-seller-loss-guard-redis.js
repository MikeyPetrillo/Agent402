// A seller's undelivered daily spend (src/seller-loss-guard.js) is one count
// ACROSS replicas on a REAL Redis: each child process is its own replica, so
// what one lost is read by the next. Control: another seller is not affected.
// Requires REDIS_URL (under CI a missing one fails).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
if (!String(process.env.REDIS_URL || "").trim()) {
  const msg = "test-seller-loss-guard-redis: no REDIS_URL; start a local Redis and export REDIS_URL";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing Redis is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}`); process.exit(0);
}

if (process.argv[2] === "child") {
  const { reserveSellerSpend, closeSellerSpend } = await import("../src/seller-loss-guard.js");
  const r = await reserveSellerSpend({ seller: process.argv[3], payer: process.argv[4], usd: 1 });
  if (r.ok) closeSellerSpend(r.handle, 3);
  await new Promise((f) => setTimeout(f, 300));
  console.log(`granted=${r.ok}`);
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const env = { ...process.env, POW_SECRET: "test", SHARED_LIMITS_PREFIX: `slg${process.pid}${Date.now().toString(36)}` };
delete env.SOR_SELLER_UNDELIVERED_DAILY_USD;
const replica = (seller, payer = "z") => /granted=true/.test(spawnSync(process.execPath, [SELF, "child", seller, payer], { env, encoding: "utf8" }).stdout);
const seen = [1, 2, 3].map((n) => replica("https://shared.example", `buyer${n}`));
ok(seen.join() === "true,true,false", `two buyers' losses on two replicas hold the seller on a third (${seen.join()})`);
ok(replica("https://other.example", "buyer1"), "control: another seller is tried");
ok(!replica("https://other.example", "buyer1") && replica("https://other.example", "buyer2"), "a buyer past its half on one replica is passed over on the next; another buyer is not");
// One buyer failing on several replicas at once adds its half and no more.
const { spawn } = await import("node:child_process");
const both = await Promise.all([1, 2, 3].map(() => new Promise((f) => { let out = ""; const c = spawn(process.execPath, [SELF, "child", "https://race.example", "solo"], { env }); c.stdout.on("data", (d) => { out += d; }); c.on("close", () => f(/granted=true/.test(out))); })));
ok(both.some(Boolean) && replica("https://race.example", "other"), `one buyer on three replicas at once does not hold the seller for another (${both.join()})`);
console.log(`\ntest-seller-loss-guard-redis: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

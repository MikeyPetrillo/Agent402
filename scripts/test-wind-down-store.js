// The wind-down switch's store (src/wind-down.js) never lands in a shared
// temp path. With no state database, no WIND_DOWN_FILE and no /data volume
// the switch is env-only: a fresh process reads off, a set is refused (503)
// and nothing is written to the system temp directory, so one suite or a
// hand run can never leave every later boot on the machine winding down.
// With a store of its own (WIND_DOWN_FILE, as ownStoreEnv gives every suite)
// the stored switch survives a restart. A fresh boot with no store and no
// env is not winding down.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { bootServer } from "./lib/boot-server.js";
import { fileURLToPath } from "node:url";
import { childJson } from "./lib/child-json.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const strays = () => [...new Set(["/tmp", tmpdir()])].flatMap((d) => { try { return readdirSync(d).filter((n) => /^wind-down/.test(n)).map((n) => join(d, n)); } catch { return []; } });
const before = new Set(strays());

// A child with no store anywhere: no state database, no WIND_DOWN_FILE.
const env = { ...process.env };
for (const k of ["STATE_DATABASE_URL", "WIND_DOWN_FILE", "WIND_DOWN_BOOK_FILE", "SERVICE_WIND_DOWN", "REDIS_URL"]) delete env[k];
const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
  const W = await import(${JSON.stringify(join(ROOT, "src/wind-down.js"))});
  const out = { first: W.windDownOn() };
  try { await W.setWindDown(true, { note: "hygiene" }); out.set = "stored"; } catch (e) { out.set = e.statusCode || "threw"; }
  W.__resetWindDownForTests(); await W.loadWindDown(); out.after = W.windDownOn(); out.source = W.windDownState().source;
  console.log(JSON.stringify(out));`], { env, encoding: "utf8", cwd: ROOT });
let r = null; try { r = childJson(child.stdout); } catch { /* reported below */ }
ok(r && r.first === false, `with no store and no env the switch reads off (${child.stdout.trim()} ${child.stderr.slice(0, 200)})`);
ok(r && r.set === 503 && r.after === false, "with no durable store a set is refused and nothing is kept for the next process");
const after = strays().filter((p) => !before.has(p));
ok(after.length === 0, `nothing named wind-down is written to the system temp directory${after.length ? ` (${after.join(", ")})` : ""}`);
for (const p of after) rmSync(p, { force: true });

// With a store of its own, the stored switch survives a restart.
const DIR = mkdtempSync(join(tmpdir(), "wind-down-store-"));
try {
  const own = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const W = await import(${JSON.stringify(join(ROOT, "src/wind-down.js"))});
    await W.setWindDown(true, { note: "own" }); W.__resetWindDownForTests(); await W.loadWindDown();
    console.log(JSON.stringify({ on: W.windDownOn(), source: W.windDownState().source }));`], { env: { ...env, WIND_DOWN_FILE: join(DIR, "wd.json") }, encoding: "utf8", cwd: ROOT });
  ok(/"on":true,"source":"stored"/.test(own.stdout) && existsSync(join(DIR, "wd.json")), "control: with its own WIND_DOWN_FILE the stored switch survives a restart");
} finally { rmSync(DIR, { recursive: true, force: true }); }

// A fresh boot (its own stores, no env) is not winding down.
const srv = await bootServer({ env: { FREE_MODE: "true", SERVICE_WIND_DOWN: "" }, stores: "wind-down-fresh" });
try {
  const page = await fetch(`${srv.url}/monitors`).then((x) => x.text());
  ok(!/Monitors are <em>closed/.test(page) && /Subscribe/.test(page), "a fresh boot with no store and no env sells monitors (not winding down)");
} finally { await srv.stop(); }
ok(strays().filter((p) => !before.has(p)).length === 0, "the boot left nothing named wind-down in the system temp directory");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

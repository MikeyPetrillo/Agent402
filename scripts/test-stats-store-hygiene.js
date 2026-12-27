// Every suite that reaches src/ (an import, or a booted src/server.js) runs on
// a stats store of its own, never the machine-wide agent402-stats.db in the
// system temp directory (scripts/lib/own-stats.js says why).
//
//   1. Static: a suite that reaches src/ has, as its FIRST import statement,
//      ./lib/offline-stores.js or ./lib/file-mode.js (both import
//      ./lib/own-stats.js) or ./lib/own-stats.js itself. A new suite without
//      one fails here. There is no baseline: every suite is on it.
//   2. A suite that boots src/server.js and spawns anything passes the
//      environment on (`...process.env`, bootServer or ownStoreEnv), so the
//      child reads the directory the pin chose.
//   3. Run: a child that imports each pin gets a fresh directory, src/stats.js
//      imported after it opens its file there, a directory the caller exported
//      is kept, and the fresh one is removed when the child exits.
//
//   node scripts/test-stats-store-hygiene.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childJson } from "./lib/child-json.js";
import { usesSrc, firstImport } from "./test-offline-stores-import.js";

const DIR = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// --- 1. the first import is a pin ------------------------------------------------
const PIN_RE = /^\s*import\s+["']\.\/lib\/(offline-stores|file-mode|own-stats)\.js["']/;
export const ownsStats = (text) => { const line = firstImport(text); return line != null && PIN_RE.test(line); };
// Static readers whose only "src/" text is the pattern they search for.
const STATIC_ONLY = new Set(["test-offline-stores-import.js"]);

ok(ownsStats(`// why\nimport "./lib/offline-stores.js";\nimport { a } from "../src/a.js";\n`), "control: the offline pin first counts");
ok(ownsStats(`import "./lib/own-stats.js"; // x\nimport { a } from "../src/a.js";\n`), "control: own-stats first counts");
ok(!ownsStats(`import { spawn } from "node:child_process";\nspawn(process.execPath, ["src/server.js"]);\n`), "control: a planted boot with no pin is seen");
ok(!ownsStats(`import { a } from "../src/stats.js";\nimport "./lib/own-stats.js";\n`), "control: a pin after a src/ import is seen");
ok(!ownsStats(`const m = await import("../src/stats.js");\n`), "control: a dynamic import with no pin is seen");

const files = readdirSync(DIR).filter((f) => /^test-.*\.(m?js)$/.test(f)).sort();
const texts = new Map(files.map((f) => [f, readFileSync(join(DIR, f), "utf8")]));
const reaching = files.filter((f) => usesSrc(texts.get(f)) && !STATIC_ONLY.has(f));
const shared = reaching.filter((f) => !ownsStats(texts.get(f)));
ok(reaching.length > 500, `read ${reaching.length} suites that reach src/ (the scan sees the fleet)`);
ok(shared.length === 0, `every suite that reaches src/ takes a stats store of its own with its first import (import "./lib/own-stats.js", or the offline pin)${shared.length ? `:\n  ${shared.join("\n  ")}` : ""}`);

// --- 2. a booting suite passes its environment on ---------------------------------
const BOOTS_SERVER = /["'`]src\/server\.js["'`]|["'`]src["'`]\s*,\s*["'`]server\.js["'`]/;
const SPAWNS = /\b(?:spawn|spawnSync|fork|execFile|execFileSync)\s*\(/;
const PASSES_ENV = /\.\.\.process\.env\b|\bbootServer\s*\(|\bownStoreEnv\s*\(/;
// A custom env on every spawn and none of them the server's.
const NO_SERVER_CHILD = new Set(["test-doc-snippets.js"]);
// A suite boots the server by naming src/server.js, or through
// scripts/lib/boot-server.js (bootServer() spawns it with the caller's env).
const BOOTS_VIA_HELPER = /from\s+["']\.\/lib\/boot-server\.js["']/;
const booting = files.filter((f) => BOOTS_SERVER.test(texts.get(f)) || BOOTS_VIA_HELPER.test(texts.get(f)));
const dropping = booting.filter((f) => SPAWNS.test(texts.get(f)) && /\benv\s*:/.test(texts.get(f)) && !PASSES_ENV.test(texts.get(f)) && !NO_SERVER_CHILD.has(f));
ok(booting.length > 200, `read ${booting.length} suites that boot src/server.js (by name or through scripts/lib/boot-server.js)`);
ok(BOOTS_VIA_HELPER.test('import { bootServer } from "./lib/boot-server.js";'), "control: a boot through the helper is counted");
ok(dropping.length === 0, `no suite that boots src/server.js builds a child environment without the caller's${dropping.length ? `:\n  ${dropping.join("\n  ")}` : ""}`);
ok(BOOTS_SERVER.test('spawn(process.execPath, [join(ROOT, "src", "server.js")])') && !PASSES_ENV.test("env: { PATH: process.env.PATH }"), "control: a boot with a bare environment would be seen");

// --- 3. the pins, run ------------------------------------------------------------
const TMP = tmpdir();
const probe = (pin, { preset, stats = false } = {}) => {
  const code = `
    await import(${JSON.stringify(new URL(`./lib/${pin}`, import.meta.url).href)});
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = process.env.STATS_DB_DIR || "";
    ${stats ? `await import(${JSON.stringify(new URL("../src/stats.js", import.meta.url).href)});` : ""}
    console.log(JSON.stringify({ dir, isDir: !!dir && existsSync(dir), file: !!dir && existsSync(join(dir, "agent402-stats.db")) }));
    process.exit(0);`;
  const env = { ...process.env, FREE_MODE: "true" };
  delete env.STATS_DB_DIR; // this suite's own pin set it; the child starts as a fresh shell would
  if (preset) env.STATS_DB_DIR = preset;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: join(DIR, ".."), env, encoding: "utf8", timeout: 120_000 });
  try { return childJson(r.stdout); } catch { return { error: `${r.status} ${String(r.stderr).slice(-400)}` }; }
};
for (const pin of ["own-stats.js", "offline-stores.js", "file-mode.js"]) {
  const a = probe(pin), b = probe(pin);
  ok(a.isDir && a.dir !== TMP && a.dir !== "/tmp" && a.dir !== "/data", `${pin}: the child reads a directory of its own (${a.error || "set"})`);
  ok(a.dir && b.dir && a.dir !== b.dir, `${pin}: two runs get two directories`);
  ok(a.dir && !existsSync(a.dir), `${pin}: the directory is removed when the process exits`);
}
{
  const s = probe("offline-stores.js", { stats: true });
  ok(s.file === true, `src/stats.js imported after the pin opens its file in that directory (${s.error || JSON.stringify(s)})`);
  const mine = mkdtempSync(join(TMP, "a402-stats-hygiene-"));
  const k = probe("own-stats.js", { preset: mine, stats: true });
  ok(k.dir === mine && k.file === true, "a directory the caller exported is kept and used");
  ok(existsSync(mine), "...and is not removed by the child that did not create it");
  rmSync(mine, { recursive: true, force: true });
}

// A suite stopped by a signal removes its directory too, and ends as it would
// have without the pin: killed by that signal, or, with a listener of its
// own, the way that listener ends it.
{
  const PIN = new URL("./lib/own-stats.js", import.meta.url).href;
  const stopped = (sig, own) => new Promise((resolve) => {
    const code = `await import(${JSON.stringify(PIN)});${own ? ` process.on(${JSON.stringify(sig)}, () => process.exit(7));` : ""} process.stdout.write(process.env.STATS_DB_DIR + "\\n"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, STATS_DB_DIR: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", sent = false;
    const deadline = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (b) => { out += b; if (!sent && out.includes("\n")) { sent = true; child.kill(sig); } });
    child.on("exit", (code, signal) => { clearTimeout(deadline); resolve({ dir: out.trim(), code, signal }); });
  });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    const a = await stopped(sig, false);
    ok(a.dir.includes("a402-stats-") && a.signal === sig && a.code === null, `${sig}: the suite still ends killed by ${sig} (code ${a.code}, signal ${a.signal})`);
    ok(a.dir && !existsSync(a.dir), `${sig}: the directory is removed when the suite is stopped by it`);
    const b = await stopped(sig, true);
    ok(b.code === 7 && b.signal === null, `${sig}: a suite with its own listener ends the way that listener says (code ${b.code}, signal ${b.signal})`);
    ok(b.dir && !existsSync(b.dir), `${sig}: and its directory is removed on that exit`);
  }
}

// --- 4. no store defaults to the shared temp directory -------------------------
// A store or switch whose file falls back to /tmp (or os.tmpdir()) is shared by
// every process on the machine: one suite's write is every later boot's state
// (a stored wind-down switch left one machine's boots winding down). A store
// follows the state database, its own *_FILE variable (which ownStoreEnv points
// into the suite's own directory) or the data root (src/data-root.js:
// AGENT402_DATA_DIR, which ownStoreEnv and every suite's own-stats set to a
// directory of their own, else /data, else /tmp under NODE_ENV=production, else the
// checkout's own data directory). Only these modules may name
// the temp directory, each for the reason written beside it.
{
  const TMP_DEFAULT = /"\/tmp"|"\/tmp\/|tmpdir\(\)/;
  const ALLOWED = new Map([
    ["src/data-root.js", "the one fallback every store reads: a production container's own temp directory, never a checkout's default; AGENT402_DATA_DIR overrides it and every suite sets that"],
    ["src/backup.js", "a fresh mkdtemp directory per backup run, removed after it: scratch, never state"],
    ["src/gateway-nanopayments.js", "a fresh mkdtemp directory per process for lost-transfer scratch files: never shared"],
    ["src/router-pool.js", "a fresh mkdtemp scratch directory per worker pool: never shared"],
    ["src/tools/media-kit.js", "a fresh mkdtemp directory per media call, removed after it: scratch, never state"],
    ["src/tools/video-join-kit.js", "a fresh mkdtemp directory per join call, removed after it: scratch, never state"],
    ["src/private-cache-dir.js", "this user's private cache folder (the OCR engine's, which caches nothing): 0700, never a link or another user's, no suite's state"],
    ["src/server.js", "names /tmp only inside a comment's example input, never as a store"],
  ]);
  const SRC = join(DIR, "..", "src");
  const walkSrc = (d) => readdirSync(join(SRC, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkSrc(join(d, e.name)) : e.name.endsWith(".js") ? [join(d, e.name)] : []));
  const found = walkSrc("").map((f) => `src/${f}`).filter((f) => TMP_DEFAULT.test(readFileSync(join(DIR, "..", f), "utf8")));
  const added = found.filter((f) => !ALLOWED.has(f));
  ok(TMP_DEFAULT.test('const DATA_ROOT = () => (existsSync("/data") ? "/data" : "/tmp");') && !TMP_DEFAULT.test('existsSync("/data") ? "/data/wind-down.json" : null'), "control: a /tmp fallback is seen and a /data-or-nothing default is not");
  ok(found.length > 0 && added.length === 0, `no src/ module outside the written list names the shared temp directory${added.length ? ` (${added.join(", ")})` : ""}`);
  ok([...ALLOWED.values()].every((why) => typeof why === "string" && why.length > 20), "every allowed module carries its written reason");
  const stale = [...ALLOWED.keys()].filter((f) => !found.includes(f));
  ok(!stale.length, `the list holds no module that no longer names it${stale.length ? ` (${stale.join(", ")})` : ""}`);
  const scratch = [...ALLOWED.keys()].filter((f) => /mkdtemp/.test(ALLOWED.get(f)));
  ok(scratch.every((f) => /mkdtemp(?:Sync)?\(/.test(readFileSync(join(DIR, "..", f), "utf8"))), "a module allowed as scratch does make a fresh directory");
  ok(!ALLOWED.has("src/wind-down.js") && !TMP_DEFAULT.test(readFileSync(join(DIR, "..", "src/wind-down.js"), "utf8")), "the wind-down switch has no temp default");
  // The data root is each suite's own: ownStoreEnv names one per server it
  // boots, and own-stats (imported by every offline suite) names one per process.
  const { ownStoreEnv } = await import("./lib/own-stores.js");
  const e1 = ownStoreEnv("hyg-a"), e2 = ownStoreEnv("hyg-b");
  ok(e1.AGENT402_DATA_DIR && e2.AGENT402_DATA_DIR && e1.AGENT402_DATA_DIR !== e2.AGENT402_DATA_DIR && e1.AGENT402_DATA_DIR !== TMP && e1.AGENT402_DATA_DIR !== "/tmp", "two booted servers get two data roots");
  for (const e of [e1, e2]) rmSync(e.AGENT402_DATA_DIR, { recursive: true, force: true });
  const { dataRoot } = await import("../src/data-root.js");
  ok(dataRoot({ AGENT402_DATA_DIR: "/x/y" }) === "/x/y" && ["/data", "/tmp"].includes(dataRoot({ NODE_ENV: "production" })), "the data root reads AGENT402_DATA_DIR first, then the volume, then /tmp under NODE_ENV=production (the checkout's own directory otherwise: scripts/test-data-root.js)");
  ok(typeof process.env.AGENT402_DATA_DIR === "string" && process.env.AGENT402_DATA_DIR === process.env.STATS_DB_DIR && process.env.AGENT402_DATA_DIR !== "/tmp", "this suite (own-stats) has a data root of its own");
  // The local CI job runner names one data root for its whole job (marked
  // AGENT402_JOB_DATA_DIR): a suite under it still gets a root of its own, and
  // a root a caller exported without the mark is kept for the suite and its
  // children.
  {
    const PIN = new URL("./lib/own-stats.js", import.meta.url).href;
    const job = mkdtempSync(join(tmpdir(), "hyg-job-"));
    const rootsOf = (extra) => {
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(PIN)}); process.stdout.write(JSON.stringify({ data: process.env.AGENT402_DATA_DIR, stats: process.env.STATS_DB_DIR }));`], { env: { ...process.env, STATS_DB_DIR: "", AGENT402_DATA_DIR: "", AGENT402_JOB_DATA_DIR: "", ...extra }, encoding: "utf8" });
      try { return JSON.parse(r.stdout); } catch { return {}; }
    };
    const underJob = rootsOf({ AGENT402_DATA_DIR: job, AGENT402_JOB_DATA_DIR: job });
    ok(underJob.data && underJob.data === underJob.stats && underJob.data !== job, `a suite under the job runner's root gets a data root of its own (${underJob.data})`);
    const chosen = rootsOf({ AGENT402_DATA_DIR: job });
    ok(chosen.data === job, "control: a data root the caller exported without the job mark is kept");
    rmSync(job, { recursive: true, force: true });
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

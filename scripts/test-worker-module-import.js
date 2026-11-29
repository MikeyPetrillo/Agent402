// A worker module imported outside a worker thread is harmless to its importer.
// Scripts that walk src/tools (scripts/check-bazaar.mjs imports every module
// there) load the *-worker.js files too: each one's import may fail, but it
// must not end the importing process later, leave a rejection unhandled, or
// silence the importer's console.
//
//   node scripts/test-worker-module-import.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childJson } from "./lib/child-json.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const workers = readdirSync(join(ROOT, "src/tools")).filter((f) => /-worker\.js$/.test(f)).sort();
ok(workers.includes("image-heif-worker.js"), `the walk finds the worker modules (${workers.length})`);

// 1. Each worker module alone, in a fresh process: the import settles, nothing
//    rejects afterwards, and console.log still writes after it.
for (const file of workers) {
  const href = pathToFileURL(join(ROOT, "src/tools", file)).href;
  const code = `
    let unhandled = 0;
    process.on("unhandledRejection", () => { unhandled++; });
    process.on("uncaughtException", () => { unhandled++; });
    let imported = false;
    try { await import(${JSON.stringify(href)}); imported = true; } catch { /* a refused import is fine */ }
    await new Promise((r) => setTimeout(r, 400));
    console.log(JSON.stringify({ imported, unhandled }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  let out = null;
  try { out = childJson(r.stdout); } catch { /* reported below */ }
  ok(r.status === 0 && out && out.unhandled === 0,
    `${file}: importing it outside a worker leaves the importer running, its console writing, nothing unhandled (exit ${r.status}${out ? `, unhandled ${out.unhandled}` : ", no result line: console silenced or process ended"})`);
}

// 2. The module walk CI runs: check-bazaar.mjs finishes and prints its verdict.
{
  const r = spawnSync(process.execPath, ["scripts/check-bazaar.mjs"], { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
  const said = `${r.stdout}${r.stderr}`;
  ok(r.status === 0 && /clean/.test(r.stdout), `check-bazaar.mjs walks every tool module and reports clean (exit ${r.status}: ${said.trim().slice(-200)})`);
}

console.log(`\ntest-worker-module-import: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

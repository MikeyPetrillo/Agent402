#!/usr/bin/env node
// start.js sets --external-memory-accounted-in-global-limit for the API server.
// This runs the same churn of buffers beside a live heap with and without the
// flag, set the way start.js sets it (at run time, not on the command line),
// and counts full collections: without it each 64 MB of buffers starts one.
//
//   node scripts/test-gc-external-limit.js
import "./lib/offline-stores.js";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const FLAG = "--external-memory-accounted-in-global-limit";
const start = readFileSync(new URL("../start.js", import.meta.url), "utf8");
ok(start.includes(`setFlagsFromString("${FLAG}")`) && start.indexOf(FLAG) < start.indexOf('"./src/server.js");'), "start.js sets the flag before the server loads");
ok(/GC_EXTERNAL_LIMIT[^\n]*!== "off"/.test(start), "GC_EXTERNAL_LIMIT=off leaves the engine's default");

const child = (flag) => `
  import v8 from "node:v8"; import { PerformanceObserver } from "node:perf_hooks";
  if (${JSON.stringify(flag)}) v8.setFlagsFromString(${JSON.stringify(flag)});
  let major = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.detail.kind === 4) major++; }).observe({ entryTypes: ["gc"] });
  const live = []; for (let i = 0; i < 2000000; i++) live.push({ i, s: "row " + i });
  const turn = () => new Promise((r) => setTimeout(r, 2)); await turn(); major = 0;
  let keep = []; for (let i = 0; i < 1200; i++) { keep.push(new Uint8Array(2 * 1024 * 1024).fill(1)); if (keep.length > 120) keep = keep.slice(60); await turn(); }
  await new Promise((r) => setTimeout(r, 50)); console.log(JSON.stringify({ major, kept: live.length })); process.exit(0);`;
const run = (flag) => { const r = spawnSync(process.execPath, ["--max-old-space-size=2048", "--input-type=module", "-e", child(flag)], { encoding: "utf8", timeout: 120_000 }); try { return JSON.parse(r.stdout.trim()); } catch { return { major: NaN, err: r.stderr.slice(0, 300) }; } };
const without = run(""), withFlag = run(FLAG);
ok(without.major >= 8, `control: without the flag the buffers start full collections (${without.major})`);
ok(withFlag.major * 4 <= without.major * 3 && without.major - withFlag.major >= 5, `with the flag set at run time there are at most three quarters as many (${withFlag.major} against ${without.major}${withFlag.err ? `, ${withFlag.err}` : ""})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

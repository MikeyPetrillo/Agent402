#!/usr/bin/env node
// The deploy job's verdict over several runs of scripts/bazaar-validate.js,
// graded per route, not per run.
//
//   node scripts/bazaar-gate.js run-1.txt run-2.txt run-3.txt
//
// Each file is one run's output. A route is read from its row
// ("ok   <METHOD> <path> - ...", "FAIL <METHOD> <path> - ...",
// "??  <METHOD> <path> - ..."), and its verdict over the runs is:
//   valid       valid in at least one run (a listing that reads INVALID while
//               the new build is still reaching the edge and valid a minute
//               later is valid);
//   invalid     read INVALID in at least one run and valid in none;
//   unreadable  no run could read it.
// One run's verdict says nothing about the routes it could not read: a route
// that read INVALID in the only run that read it is invalid, whatever a later
// run that read nothing reports.
// Exit 0 = every route valid; 1 = at least one route invalid; 2 = none
// invalid and at least one unreadable (or no run printed a single row).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ROW = /^(ok {3}|FAIL |\?\? {2})([A-Z]+ \/\S*) - /;
const STATUS = { "ok   ": "valid", "FAIL ": "invalid", "??  ": "unreadable" };

/** One run's rows: Map<route, "valid" | "invalid" | "unreadable">. */
export function parseRun(text) {
  const rows = new Map();
  for (const line of String(text || "").split("\n")) {
    const m = ROW.exec(line);
    if (m) rows.set(m[2], STATUS[m[1]]);
  }
  return rows;
}

/** Per-route verdicts over the runs, and the exit code. */
export function gradeRuns(runTexts) {
  const verdicts = new Map();
  for (const text of runTexts) {
    for (const [route, status] of parseRun(text)) {
      const prev = verdicts.get(route);
      if (prev === "valid") continue;
      if (status === "valid") verdicts.set(route, "valid");
      else if (status === "invalid") verdicts.set(route, "invalid");
      else if (prev === undefined) verdicts.set(route, "unreadable");
    }
  }
  const of = (v) => [...verdicts].filter(([, s]) => s === v).map(([r]) => r).sort();
  const invalid = of("invalid"), unreadable = of("unreadable"), valid = of("valid");
  const code = invalid.length ? 1 : unreadable.length || verdicts.size === 0 ? 2 : 0;
  return { code, routes: verdicts.size, valid, invalid, unreadable };
}

function main() {
  const files = process.argv.slice(2);
  if (!files.length) { console.error("usage: node scripts/bazaar-gate.js <run output file>..."); process.exit(2); }
  const texts = files.map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } });
  const g = gradeRuns(texts);
  console.log(`bazaar-gate: ${g.routes} route(s) over ${files.length} run(s): ${g.valid.length} valid, ${g.invalid.length} invalid, ${g.unreadable.length} unreadable`);
  for (const r of g.invalid) console.log(`INVALID on every run that read it: ${r}`);
  for (const r of g.unreadable) console.log(`UNREADABLE on every run: ${r}`);
  process.exit(g.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

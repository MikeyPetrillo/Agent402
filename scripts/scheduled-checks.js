#!/usr/bin/env node
// Starts every scheduled check GitHub did not start.
//
//   node scripts/scheduled-checks.js      (GH_TOKEN with actions: write, GITHUB_REPOSITORY)
//   DRY_RUN=1 prints the plan and starts nothing.
//
// GitHub starts a schedule hours late or not at all: single schedules go more
// than a day without a run, and a newer workflow can go weeks. All of them
// together were never quiet for more than 5.5 hours in 25 days (measured
// 2026-12-17), so scheduled-checks.yml rides the completion of the others and
// runs this, which reads each check's newest run on main
// (scripts/scheduled-checks.json) and dispatches the ones past their window,
// with the inputs that make the run the scheduled one.
//
// Exit 0: every check ran inside its window, or was just started. Exit 2: a
// check is still without a run pageAfterHours past its window (a start did not
// take), or one this never starts is past its window. Exit 1: a read or a
// start failed. Exit 3: a tick worked through the table in the last 30 minutes
// (SCHEDULED_CHECKS_STATE), so this one read nothing: the workflow then neither
// pages nor closes. The names are printed here, in the run log only.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const HOUR = 3_600_000;
export const DEFAULT_EVENTS = Object.freeze(["schedule", "workflow_dispatch"]);
// A run that never did the check: its job was skipped, or GitHub could not
// start it. A failed run did run (its own page says so). So did a cancelled one
// that lasted: GitHub reports a job past its time limit as cancelled.
const NOT_A_RUN = new Set(["skipped", "startup_failure", "stale"]);
export const CANCELLED_RAN_MS = 3 * 60_000;
export function neverRan(r) {
  if (NOT_A_RUN.has(r?.conclusion)) return true;
  if (r?.conclusion !== "cancelled") return false;
  const ms = Date.parse(r.updated_at || "") - Date.parse(r.run_started_at || r.created_at || "");
  return !(ms > CANCELLED_RAN_MS);
}
/** A tick that worked through the table this recently is enough: the next one reads nothing. */
export const TICK_EVERY_MS = 30 * 60_000;

export function loadTable(file = new URL("./scheduled-checks.json", import.meta.url)) {
  return JSON.parse(readFileSync(file, "utf8"));
}
export const checkName = (c) => (c.name ? `${c.file} (${c.name})` : c.file);

const ofCheck = (check, runs) => {
  if (!check.title) return runs || [];
  const named = (runs || []).filter((r) => r?.display_title === check.title);
  return named.length || !check.oldTitle ? named : (runs || []).filter((r) => r?.display_title === check.oldTitle);
};
/** A start here can spend money or restart production: at most one a window, whatever became of it. */
export const oncePerWindow = (check) => check.spends === true || check.restarts === true;
/** Was the check started by a dispatch inside its window, however that run ended? */
export function startedInWindow(check, runs, now) {
  return ofCheck(check, runs).some((r) => r?.event === "workflow_dispatch" && now - Date.parse(r.created_at || "") <= check.windowHours * HOUR);
}

/** The newest run that counts for a check, in ms, or null. */
export function lastRunMs(check, runs) {
  let newest = null;
  for (const r of ofCheck(check, runs)) {
    if (neverRan(r)) continue;
    const t = Date.parse(r?.created_at || "");
    if (Number.isFinite(t) && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/**
 * What to do about one check: "ok", "start", "start-and-page" or "page".
 * A check that never ran is started at once, and paged once two starts came
 * to nothing (`voided`: its cancelled or skipped runs).
 */
export function judgeCheck(check, { lastMs, voided = 0, now, pageAfterHours }) {
  const never = !Number.isFinite(lastMs);
  const ageHours = never ? Infinity : (now - lastMs) / HOUR;
  if (check.startable === false) return { action: ageHours > check.windowHours ? "page" : "ok", ageHours, never };
  if (never) return { action: voided >= 2 ? "start-and-page" : "start", ageHours, never };
  if (ageHours <= check.windowHours) return { action: "ok", ageHours, never };
  return { action: ageHours > check.windowHours + pageAfterHours ? "start-and-page" : "start", ageHours, never };
}

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });

export function runAll({ repo, table = loadTable(), now = Date.now(), dry = false, run = gh, log = console.log } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || ""))) throw new Error("GITHUB_REPOSITORY is not set");
  const out = { started: [], paged: [], failed: [], ok: [] };
  const groups = new Set();
  for (const c of table.checks) {
    const name = checkName(c);
    try {
      const runs = (c.events || DEFAULT_EVENTS).flatMap((e) => JSON.parse(run(["api", `repos/${repo}/actions/workflows/${c.file}/runs?branch=main&event=${e}&per_page=50`])).workflow_runs || []);
      const v = judgeCheck(c, { lastMs: lastRunMs(c, runs), voided: ofCheck(c, runs).filter(neverRan).length, now, pageAfterHours: table.pageAfterHours });
      const age = v.never ? "no run on record" : `last run ${v.ageHours.toFixed(1)} h ago`;
      if (v.action === "ok") { out.ok.push(name); continue; }
      const held = v.action !== "page" && oncePerWindow(c) && startedInWindow(c, runs, now);
      if (v.action !== "start" || (held && v.never)) out.paged.push(name);
      if (v.action === "page") { log(`MISSED ${name}: ${age}, window ${c.windowHours} h; not started here (${c.why})`); continue; }
      if (held) { log(`held ${name}: ${age}; already started once inside its ${c.windowHours} h window, and it can ${c.restarts ? "restart production" : "spend"}`); continue; }
      // One waiting run of a concurrency group replaces another: the rest start on the next tick.
      if (c.group && groups.has(c.group)) { log(`waits ${name}: ${age}; another of its group was just started`); continue; }
      if (c.group) groups.add(c.group);
      log(`${dry ? "would start" : "start"} ${name}: ${age}, window ${c.windowHours} h`);
      if (!dry) run(["workflow", "run", c.file, "--repo", repo, "--ref", "main", ...Object.entries(c.inputs || {}).flatMap(([k, val]) => ["-f", `${k}=${val}`])]);
      out.started.push(name);
    } catch (e) {
      out.failed.push(name);
      log(`::warning::${name}: ${String(e?.stderr || e?.message || e).replace(/\s+/g, " ").slice(0, 200)}`);
    }
  }
  log(`${out.ok.length} inside their window, ${out.started.length} ${dry ? "to start" : "started"}, ${out.paged.length} missed, ${out.failed.length} could not be read or started`);
  return { ...out, code: out.paged.length ? 2 : out.failed.length ? 1 : 0 };
}

/** Did a tick work through the table less than TICK_EVERY_MS ago? A state that cannot be read says no. */
export function tickedRecently(state, now = Date.now()) {
  const at = Number(state?.at);
  return Number.isFinite(at) && at <= now && now - at < TICK_EVERY_MS;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const file = process.env.SCHEDULED_CHECKS_STATE || "";
  let state = null;
  try { if (file) state = JSON.parse(readFileSync(file, "utf8")); } catch { state = null; }
  if (process.env.SCHEDULED_CHECKS_FORCE !== "1" && tickedRecently(state)) { console.log("a tick read every check less than 30 minutes ago: nothing read"); process.exit(3); }
  try {
    const dry = process.env.DRY_RUN === "1";
    const r = runAll({ repo: process.env.GITHUB_REPOSITORY, dry });
    if (file && !dry && !r.failed.length) writeFileSync(file, JSON.stringify({ at: Date.now() }));
    process.exit(r.code);
  } catch (e) { console.error(e.message); process.exit(1); }
}

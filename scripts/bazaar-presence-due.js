#!/usr/bin/env node
// Whether this presence-check run goes on to the check (scripts/lib/presence-fallback.js):
// reads this workflow's recent runs with gh and writes due=true|false to
// $GITHUB_OUTPUT. Any read that fails reads as due (a check too many, never one too few).
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fallbackDue, FALLBACK_CRON, FALLBACK_MAX_AGE_HOURS } from "./lib/presence-fallback.js";

const repo = process.env.GITHUB_REPOSITORY || "";
const event = process.env.EVENT_NAME || "";
const schedule = process.env.EVENT_SCHEDULE || "";
const currentId = process.env.GITHUB_RUN_ID || "";
const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });

let runs = null;
if (event === "schedule" && schedule.trim() === FALLBACK_CRON) {
  try {
    const list = JSON.parse(gh(["run", "list", "--repo", repo, "--workflow", "bazaar-presence.yml", "--limit", "20", "--json", "databaseId,createdAt,status"]));
    const since = Date.now() - FALLBACK_MAX_AGE_HOURS * 3600_000;
    runs = [];
    for (const r of list) {
      const row = { id: r.databaseId, createdAt: r.createdAt, status: r.status, presenceRan: null };
      if (String(r.databaseId) !== String(currentId) && r.status === "completed" && Date.parse(r.createdAt) >= since) {
        try {
          const jobs = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${r.databaseId}/jobs`, "--jq", "[.jobs[] | {name, conclusion}]"]));
          const p = jobs.find((j) => j.name === "presence");
          row.presenceRan = !!p && p.conclusion !== "skipped" && p.conclusion !== null;
        } catch { /* unread: not counted as a check */ }
      }
      runs.push(row);
    }
  } catch { runs = null; }
}
const v = fallbackDue({ event, schedule, currentId, runs });
console.log(`presence check due: ${v.due} (${v.reason})`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `due=${v.due}\n`);

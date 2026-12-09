// The capability gaps scripts/test-find-misses-corpus.js holds to a miss: tasks
// agents ask for that no catalog tool does. The real list names requests we do
// not serve, so it is private (the wishes are confidential): it is read from
// FIND_MISSES_GAPS_FILE, by default the operator's private fixtures folder, a
// JSON file { "gaps": [ ... ] } kept at mode 0600 and never committed.
//
// Where that file is absent (CI, a fork, any other machine) the suite runs on
// STAND_IN_GAPS below: made-up tasks of the same shape that no catalog tool
// does, so every assertion still runs; nothing is skipped. Like the stand-in
// cost table (scripts/lib/stand-in-costs.js), the stand-in proves the check
// works; only the private list proves the real gaps stay misses.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Claude Code's project folder name for a checkout path (the rule scripts/scoreboard.js projectSlugOf reads). */
const projectSlugOf = (path) => String(path).replace(/[^A-Za-z0-9]/g, "-");
/** The private list's default place, derived from this checkout's path and the home folder (no machine's path is typed). */
export function defaultFindGapsFile({ root = ROOT, home = homedir() } = {}) {
  return join(home, ".claude", "projects", projectSlugOf(root), "private", "fixtures", "find-misses-gaps.json");
}
export const DEFAULT_FIND_GAPS_FILE = defaultFindGapsFile();

/** Made-up tasks, none of them a recorded request. */
export const STAND_IN_GAPS = Object.freeze([
  "book a ferry seat between two islands",
  "order flowers delivered to a hospital room",
  "schedule a dog grooming appointment",
  "reserve a tee time at a golf course",
  "file an appeal for a city parking ticket",
  "hire a plumber to fix a leaking sink",
]);

/** { gaps, source }: the private list when its file reads as one, else the stand-in. */
export function loadFindGaps(env = process.env) {
  const file = String(env.FIND_MISSES_GAPS_FILE || "").trim() || DEFAULT_FIND_GAPS_FILE;
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch { return { gaps: [...STAND_IN_GAPS], source: "stand-in" }; }
  const parsed = JSON.parse(raw); // a file that is there and unreadable is an error, never a quiet stand-in
  const gaps = Array.isArray(parsed) ? parsed : parsed?.gaps;
  if (!Array.isArray(gaps) || !gaps.every((g) => typeof g === "string" && g.trim())) throw new Error(`${file}: expected { "gaps": [strings] }`);
  return { gaps, source: "private" };
}

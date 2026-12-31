// The history rules of scripts/test-legal-dates.js, and how it reads main's
// history: here so they can be run on histories of their own, with the reader
// and the day handed in.
//
// A row is [date, hash, tag?, revision?]. Dates only move forward, with two
// same-date exceptions: a row tagged "aside" that re-pins the untagged row
// before it, and ONE same-day revision (a fourth element, "rev2") of the row
// before it. A revision main does not hold yet carries today's date (UTC);
// with main not at hand, every revision does.
//
// MAIN'S HISTORY. A CI lane checks out shallow, so origin/main is often not
// in the checkout. Before main is called absent it is brought in once: one
// commit, refs and objects only (the working tree and the index are not
// touched), 20 s at most, every error swallowed.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REV = "rev2";
const same = (a, b) => (a || "") === (b || "");

/** Row i re-pins the untagged row before it with the footer aside (same date, same text). */
export const repinOf = (rows, i) => i > 0 && rows[i][2] === "aside" && !rows[i][3] && !rows[i - 1][2] && rows[i][0] === rows[i - 1][0];
/** Row i is the one same-day revision of the row before it: same date and tag, another hash, and the row before is no revision itself. */
export const sameDayRev = (rows, i) => i > 0 && rows[i][3] === REV && !rows[i - 1][3] && rows[i][0] === rows[i - 1][0] && same(rows[i][2], rows[i - 1][2]) && rows[i][1] !== rows[i - 1][1];

/** Why a history's order is refused, or null. `mainRows`: main's rows for the same render, or null where main is not at hand. `today`: the UTC day. */
export function orderRefusal(rows, mainRows, today) {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], prev = rows[i - 1];
    if (r.length > 4 || (r[3] !== undefined && !sameDayRev(rows, i))) return `${r[0]}: a fourth element is only "${REV}", on the one row that revises the row before it at the same date`;
    if (i === 0 || r[0] > prev[0] || repinOf(rows, i)) continue;
    if (!sameDayRev(rows, i)) return `${r[0]}: a row's date is later than the row before it`;
    if (mainRows && !mainRows.some((x) => x[0] === prev[0] && x[1] === prev[1] && same(x[2], prev[2]) && !x[3])) return `${r[0]}: a same-day revision follows a row main's history already holds, unchanged`;
    // The revision is tied to its day: one main does not hold yet (or, with main not at hand, any) is dated today.
    const onMain = Boolean(mainRows) && mainRows.some((x) => x[0] === r[0] && x[1] === r[1] && same(x[2], r[2]) && x[3] === REV);
    if (!onMain && r[0] !== today) return `${r[0]}: a new same-day revision must carry today's date (UTC)`;
  }
  return null;
}

/** Rows of main's history that are not here unchanged: matched on date, tag and revision marker. */
export function rewrittenIn(mainHist, hereHist) {
  const out = [];
  for (const [page, vs] of Object.entries(mainHist)) for (const [v, rows] of Object.entries(vs)) for (const [d, h, tag, rev] of rows) {
    const here = (hereHist[page]?.[v] || []).find((r) => r[0] === d && same(r[2], tag) && same(r[3], rev));
    if (!here || here[1] !== h) out.push(`${page} ${v} ${d}${tag ? ` (${tag})` : ""}${rev ? ` (${rev})` : ""}`);
  }
  return out;
}

/** The RENDERED table of a copy of scripts/test-legal-dates.js, or null. */
export function renderedOf(src) {
  const m = typeof src === "string" ? /const RENDERED = (\{[\s\S]*?\n\});/.exec(src) : null;
  if (!m) return null;
  try { return Function(`return (${m[1]});`)(); } catch { return null; }
}

const showMain = (cwd) => () => execFileSync("git", ["show", "origin/main:scripts/test-legal-dates.js"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
/** The fetch's arguments. `--depth=1` only in a checkout that is already
 *  shallow (a CI lane): on a full clone it would cut the history down to one
 *  commit, for that clone and every worktree linked to it. */
export const fetchMainArgs = (shallow) => ["fetch", "--no-tags", ...(shallow ? ["--depth=1"] : []), "origin", "+refs/heads/main:refs/remotes/origin/main"];
const isShallow = (cwd) => { try { return execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; } catch { return false; } };
const fetchMain = (cwd) => () => { execFileSync("git", fetchMainArgs(isShallow(cwd)), { cwd, stdio: "ignore", timeout: 20_000 }); };

/**
 * Main's history: { main, how }. `how` is "main at hand" (read from the
 * checkout), "main fetched" (brought in once, then read) or "main not at
 * hand" (`main` is null). `show` answers the file's text on main or throws;
 * `fetch` brings main in or throws. A suite hands both in.
 */
export function mainHistory({ cwd = ROOT, show = showMain(cwd), fetch = fetchMain(cwd) } = {}) {
  const read = () => { try { return renderedOf(show()); } catch { return null; } };
  let main = read();
  if (main) return { main, how: "main at hand" };
  try { fetch(); } catch { /* offline, no remote, or out of time: main stays absent */ }
  main = read();
  return main ? { main, how: "main fetched" } : { main: null, how: "main not at hand" };
}

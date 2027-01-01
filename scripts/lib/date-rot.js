// What scripts/test-date-rot.js and scripts/date-rot-sweep.js share: the
// shifted environment, one suite run, the suites the CI lanes run, each lane
// step's environment and whether it needs a shared store, the bounded run
// queue, and the two named lists.
//
// A suite "rots" when it passes today and fails once the calendar moves: it
// fixes a row at a date and reads it through a module whose clock defaults to
// Date.now(). scripts/lib/clock-shift-preload.js moves that clock; a suite
// run under it that fails only shifted is date rot.
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const PRELOAD = fileURLToPath(new URL("./clock-shift-preload.js", import.meta.url));
/** A literal ISO date in a suite's text: the fixtures that can rot. */
export const DATED_RE = /["'`]20\d\d-[01]\d-[0-3]\d/;

// Suites run shifted on every push (scripts/test-date-rot.js), each with why.
// A suite that once rotted stays here, so the same defect cannot come back.
export const RUNS = [
  { file: "scripts/test-x-reply-watch.js", why: "rotted 2026-12-16: rows fixed at 2026-12-14 were read through a view whose clock defaulted to the real one" },
  { file: "scripts/test-upstream-costs.js", why: "priced its long-context tiers on a model whose shutdown date (2027-01-14) serves a successor from that day, so the row it set stopped answering" },
  { file: "scripts/test-llm-responses.js", why: "validated its Responses bodies on a model served by a reasoning successor from its 2027-01-14 shutdown, which refuses the temperature the bodies carry" },
  { file: "scripts/test-report-synthesis.js", why: "read a model's own lowest effort while it is served as itself, which ends 2027-01-28; the scheduled dates are now read a day before it" },
  { file: "scripts/test-decide-execute.js", why: "found a product bug: the feedback handler read its token's age at the real clock, not its own; the suite's clock (2027-01-15) left the 7-day window on 2027-01-22" },
  { file: "scripts/test-llm-wire-parity.js", why: "priced its wires on openai/gpt-4o-mini, which shuts down 2027-01-14 and is served by gpt-6-luna (a 200,000-char cap) from that day" },
  { file: "scripts/test-summarize-kit.js", why: "expected the call on SUMMARY_MODEL (openai/gpt-4o-mini) by name; from its 2027-01-14 shutdown the gateway serves its successor" },
  { file: "scripts/test-model-catalog.js", why: "listed openai/gpt-4o-mini in its stub catalog and sized the metered cap on it; from its 2027-01-14 shutdown the gateway serves gpt-6-luna" },
  { file: "scripts/test-pro-clamp-at-cap.js", why: "priced a Gemini 4 model on a fixture table without the cache-write multiple, which the call needs from 2027-01-12 (GEMINI4_CACHE_WRITE_FROM)" },
  { file: "scripts/test-openai-upstream.js", why: "its temperature control named a model that refuses temperature from its 2027-01-14 shutdown; the control now runs a day before it" },
  { file: "scripts/test-fred-series-sources.js", why: "expected the default 10-year window to start in 2017 and dated the 2-year window's rows 2026: wrong from 2027-01-01 and 2028-01-01" },
  { file: "scripts/test-contractor-report.js", why: "drove the handler at the real clock against a FY2027 fixture: wrong from 2027-10-01, when FY2028 is in progress" },
  { file: "scripts/test-traffic-classifier.js", why: "warm-started a store of 2026-09-22 rows at the real clock, which the 90-day retention pruned from 2026-12-21" },
  { file: "scripts/test-data-root.js", why: "failed every shifted run of 2026-12-28, at no date: its holder process kept no reference to its database handle, and under the preload (more allocated at start) a scavenge ran within 60 ms and closed it, the -wal went with the last close, and the removed-file failure it shows never happened; the holder's timer reads the handle now" },
];

// Suites that read today on purpose: a committed date is compared with the
// real calendar, which is what they check. Never run shifted; each says why.
export const TODAY = {
  "scripts/test-dated-rows.js": "grades every dated row the code carries (data that runs out, a renewal) against the real calendar and fails 30 days before published data ends: failing with the calendar is its purpose",
};

// Suites the preload cannot shift faithfully, each with its reason; never
// run shifted. Their clock crosses into one outside node (a shell script's
// `date`, git's commit time, a file's mtime), which the preload cannot move,
// so shifted the two sides read different days, a difference no real run
// has; or they check a child's exact environment, which the shift extends.
export const UNSHIFTABLE = {
  "scripts/test-status-word-pagers.js": "writes a saved streak stamped from Date.now() and runs the heartbeat's shell steps, which read `date +%s`",
  "scripts/test-tweet-queue.js": "judges a lock file fresh by Date.now() less the file's mtime, which the filesystem stamps on the real clock",
  "scripts/test-job-result-ceiling.js": "sets a state file's mtime a minute before Date.now() and compares it with a record file the filesystem stamped on the real clock",
  "scripts/test-credits-claim-race.js": "processes race on one private-file lock (src/private-file.js lockStale): a lock read in the instant between its create and its write is aged by the file's mtime, which the shift does not move, so shifted a live lock reads days old and is taken over",
  "scripts/test-external-spend-guard-file-procs.js": "processes race on one private-file lock (src/private-file.js lockStale): a lock read in the instant between its create and its write is aged by the file's mtime, which the shift does not move, so shifted a live lock reads days old and is taken over",
  "scripts/test-image.js": "checks that the image decoder child sees only an allowlisted environment, which the shift extends with CLOCK_SHIFT_DAYS and NODE_OPTIONS",
};

/** Whole days from `now` to 3 January of the next year: the year's first
 *  days, where a window counted back from today reaches into two earlier
 *  years and a fixture built on this year's dates has none yet. */
export function daysToYearStart(now = Date.now()) {
  const d = new Date(now);
  return Math.ceil((Date.UTC(d.getUTCFullYear() + 1, 0, 3) - now) / 86_400_000);
}

/** The environment of a suite run `days` days ahead (0: the real clock, no preload). */
export function shiftedEnv(env, days) {
  // An explicit "0" (never an absent key), so a shifted parent's preload,
  // which carries its own shift into a child env that names none, leaves it.
  const out = { ...env, CLOCK_SHIFT_DAYS: "0" };
  const opts = String(out.NODE_OPTIONS || "").split(/\s+/).filter(Boolean);
  // Drop a preload an outer run already carried, so a nested run is not shifted twice over.
  const kept = [];
  for (let i = 0; i < opts.length; i++) {
    if ((opts[i] === "--require" || opts[i] === "--import") && opts[i + 1] === PRELOAD) { i++; continue; }
    kept.push(opts[i]);
  }
  if (days) { out.CLOCK_SHIFT_DAYS = String(days); kept.push("--require", PRELOAD); }
  if (kept.length) out.NODE_OPTIONS = kept.join(" "); else delete out.NODE_OPTIONS;
  return out;
}

/** Run one suite (argv), `shift` days ahead: { code, ms, tail }. Killed at timeoutMs. */
export function runSuite(argv, { shift = 0, cwd = ROOT, env = process.env, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(argv[0] === "node" ? process.execPath : argv[0], argv.slice(1), { cwd, env: shiftedEnv(env, shift), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let tail = "";
    const keep = (d) => { tail = (tail + d).slice(-60_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const kill = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } tail += `\n(killed after ${timeoutMs / 1000} s)`; }, timeoutMs);
    child.on("error", (e) => { tail += `\n${e.message}`; });
    child.on("close", (code, signal) => {
      clearTimeout(kill);
      resolve({ code: code ?? signal ?? 1, ms: performance.now() - started, tail });
    });
  });
}

/** The `t ...` command lines of every CI lane: [{ lane, step, cmd }]. */
export function laneCommands(root = ROOT) {
  const dir = new URL("scripts/ci/lanes/", `file://${root.endsWith("/") ? root : root + "/"}`);
  const out = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sh")).sort()) {
    let step = null;
    for (const line of readFileSync(new URL(f, dir), "utf8").split("\n")) {
      if (line.startsWith("# @step ")) { step = line.split(/\s+/)[2].replace(/:$/, ""); continue; }
      if (step && line.startsWith("t ")) out.push({ lane: f.replace(/\.sh$/, ""), step, cmd: line.slice(2).trim() });
    }
  }
  return out;
}

/** The suite files the lanes run as a plain `t node <file>`. */
export function laneSuites(root = ROOT) {
  const out = new Set();
  for (const { cmd } of laneCommands(root)) { const m = /^node (scripts\/[\w./-]+\.m?js)$/.exec(cmd); if (m) out.add(m[1]); }
  return out;
}

// A step whose env names one of these needs a shared store (Postgres, Redis):
// its suites fail under CI without one (the no-silent-skips rule), so neither
// the push guard nor the weekly sweep runs them shifted.
export const STORE_KEY = /^(REDIS_URL|STATE_DATABASE_URL|ANALYTICS_DATABASE_URL)/;
/** Store variables a shifted run never inherits from the caller. */
export const STORE_ENV = ["REDIS_URL", "STATE_DATABASE_URL", "STATE_DATABASE_URL_FOR_TEST", "ANALYTICS_DATABASE_URL", "LEDGER_JOURNAL_REDIS"];
// Literal values only: a `${{ }}` expression (a secret, a matrix value) is dropped.
const literal = (env) => Object.fromEntries(Object.entries(env || {}).filter(([, v]) => !/\$\{\{/.test(String(v))).map(([k, v]) => [k, String(v)]));

/** The lane steps of deploy.yml: "lane step" -> { env, store }. */
export function laneSteps(root = ROOT) {
  const wf = load(readFileSync(new URL(".github/workflows/deploy.yml", `file://${root.endsWith("/") ? root : root + "/"}`), "utf8"));
  const out = new Map();
  for (const job of Object.values(wf.jobs || {})) {
    for (const st of job.steps || []) {
      const m = /run-step\.sh (\S+) (\S+)/.exec(String(st.run || ""));
      if (!m) continue;
      const names = Object.keys({ ...(job.env || {}), ...(st.env || {}) });
      out.set(`${m[1]} ${m[2]}`, { env: { ...literal(job.env), ...literal(st.env) }, store: names.some((k) => STORE_KEY.test(k)) });
    }
  }
  return out;
}

/** Each plain `node <file>` lane suite with the step that runs it: file ->
 *  { lane, step, env, store }. A suite listed in more than one step takes a
 *  store-free one when it has one. */
export function laneSuiteSteps(root = ROOT, steps = laneSteps(root), commands = laneCommands(root)) {
  const out = new Map();
  for (const { lane, step, cmd } of commands) {
    const m = /^node (scripts\/[\w./-]+\.m?js)$/.exec(cmd);
    const s = steps.get(`${lane} ${step}`);
    if (!m || !s) continue;
    const had = out.get(m[1]);
    if (!had || (had.store && !s.store)) out.set(m[1], { lane, step, env: s.env, store: s.store });
  }
  return out;
}

/** The push guard's shifted runs: the named RUNS, then each candidate (a
 *  changed and dated suite) that is not the guard itself, not in TODAY or
 *  UNSHIFTABLE, and whose lane step needs no shared store (the sweep's rule).
 *  { targets: Map file -> { why, env }, storeSkipped: [file] }. */
export function pushTargets({ runs = RUNS, candidates = [], why = () => "", suiteSteps, self = "scripts/test-date-rot.js" }) {
  const targets = new Map();
  const storeSkipped = [];
  const envOf = (f) => suiteSteps.get(f)?.env || {};
  for (const r of runs) targets.set(r.file, { why: r.why, env: envOf(r.file) });
  for (const f of candidates) {
    if (f === self || TODAY[f] || UNSHIFTABLE[f] || targets.has(f)) continue;
    const s = suiteSteps.get(f);
    if (!s) continue;
    if (s.store) { storeSkipped.push(f); continue; }
    targets.set(f, { why: why(f), env: s.env });
  }
  return { targets, storeSkipped };
}

/** Run `items` through `run(item)` `concurrency` at a time; once `budgetMs`
 *  has passed since the start, start no further item. Returns { results,
 *  notRun }: the caller fails on a nonempty notRun, naming each one. */
export async function runBounded(items, { run, concurrency = 3, budgetMs = Infinity, now = () => performance.now() }) {
  const queue = [...items];
  const results = [];
  const started = now();
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (queue.length && now() - started < budgetMs) results.push(await run(queue.shift()));
  }));
  return { results, notRun: queue };
}

/** The lines of a failed run that say what failed. */
const failLines = (r) => String(r?.tail || "").split("\n").filter((l) => /FAIL|not ok|Error/.test(l)).slice(0, 8).map((l) => l.slice(0, 240));

/**
 * The weekly sweep's runs and verdicts. Every item runs shifted, `concurrency`
 * at a time; one that fails is held until every other run has ended, then
 * judged alone: a bound on time or CPU reads the suite's work and not its
 * neighbours' (its own CI lane runs it alone too).
 *   pass             the shifted run passed
 *   not-reproduced   a shifted run passed alone: load, not the calendar
 *   fails-unshifted  it fails alone today too
 *   rot              it passes alone today and fails alone shifted, twice
 */
export async function sweepSuites(items, { run, shift, concurrency = 3, onPass = () => {}, onHeld = () => {}, onJudged = () => {} }) {
  const results = [], held = [], queue = [...items];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const it = queue.shift();
      const r = await run(it, shift);
      if (r.code === 0) { results.push({ key: it.key, verdict: "pass", ms: Math.round(r.ms) }); onPass(it, r); } else { held.push({ it, first: r }); onHeld(it, r); }
    }
  }));
  for (const { it, first } of held) {
    let verdict = "not-reproduced", last = first;
    const alone = await run(it, shift);
    if (alone.code !== 0) {
      last = alone;
      if ((await run(it, 0)).code !== 0) verdict = "fails-unshifted";
      else if ((await run(it, shift)).code !== 0) verdict = "rot";
    }
    const row = { key: it.key, verdict, ms: Math.round(first.ms), lines: failLines(last) };
    results.push(row); onJudged(row);
  }
  return results;
}

// When the paid canary stops starting new paid legs (scripts/paid-canary.js).
//
// Two reasons, each checked before a leg starts and never in the middle of one:
//
//   1. The job's time limit is near. GitHub cancels a job at its
//      timeout-minutes, and a cancel that lands between a signed payment and
//      its answer leaves a charge nobody read. So no leg starts with less than
//      LEG_RESERVE_MS of the job's time left. The workflow records the job's
//      start (CANARY_JOB_STARTED_AT, epoch seconds, its first step) and states
//      its own limit (CANARY_JOB_TIMEOUT_MINUTES). Without both (a local or
//      hand run) there is no limit to keep clear of.
//
//   2. A production deploy is in progress. A container being replaced cuts
//      the calls it holds, so a leg bought then can be charged and answered
//      by nobody. Three reads, from the most to the least certain:
//        - the workflow's gate job, which holds a read-only token and no
//          wallet key, asks GitHub before any paying job starts
//          (scripts/canary-deploy-watch.js): a run of deploy.yml on main
//          whose `deploy` job is running holds the whole attempt;
//        - before each leg, the server's own build (GET /health meta.build):
//          a build other than the one the run began on means a new container
//          took over mid-run, and the old one is being stopped;
//        - before each leg, the same GitHub read without a token
//          (CANARY_DEPLOY_WATCH_REPO; the jobs that pay hold no GitHub token,
//          scripts/test-canary-coverage.js). GitHub limits unsigned reads by
//          address, so this one can fail; a read that fails is no hold, since
//          a guard that cannot check must not stop the monitor.
//      Each answer is kept for DEPLOY_CHECK_TTL_MS, so a run of forty legs
//      asks a few dozen times, not forty times three.
//
// A hold is final for the run: once a leg was not started, none after it is.
// Nothing here reads, needs or sees a wallet key.

/** No new paid leg starts with less than this left of the job's time limit. */
export const LEG_RESERVE_MS = 90_000;
/** How long one deploy read is kept. */
export const DEPLOY_CHECK_TTL_MS = 30_000;
/** The longest one deploy read may take. */
export const DEPLOY_CHECK_TIMEOUT_MS = 5_000;
/** The workflow file and job whose run is a production deploy. */
export const DEPLOY_WORKFLOW_FILE = "deploy.yml";
export const DEPLOY_JOB_NAME = "deploy";
export const DEPLOY_BRANCH = "main";
/** The exit code of a run held before its tool legs finished: nothing is recorded. */
export const HELD_EXIT_CODE = 6;
const JOB_PAGES_MAX = 3;

/** Ms left of the job's time limit, or null when the run states none. */
export function jobTimeLeftMs(env = process.env, nowMs = Date.now()) {
  const started = Number(env?.CANARY_JOB_STARTED_AT), minutes = Number(env?.CANARY_JOB_TIMEOUT_MINUTES);
  if (!(started > 0) || !(minutes > 0)) return null;
  return started * 1000 + minutes * 60_000 - nowMs;
}

/** The time-limit hold: a reason, or null when a leg may start. */
export function timeLimitHold(env = process.env, nowMs = Date.now()) {
  const left = jobTimeLeftMs(env, nowMs);
  if (left === null || left >= LEG_RESERVE_MS) return null;
  return `${Math.max(0, Math.round(left / 1000))} s of the job's time limit remain (no paid leg starts with less than ${LEG_RESERVE_MS / 1000} s left)`;
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * Whether the production deploy job is running now: { inProgress, runId } or
 * { inProgress: false, unknown: reason } when the read could not say.
 */
export async function readDeployInProgress({ repo, token, fetchImpl = fetch, api = "https://api.github.com" } = {}) {
  if (!REPO_RE.test(String(repo || ""))) return { inProgress: false, unknown: "no repository named" };
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "paid-canary", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const get = async (path) => {
    const res = await fetchImpl(`${api}/repos/${repo}${path}`, { headers, signal: AbortSignal.timeout(DEPLOY_CHECK_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  try {
    const runs = await get(`/actions/workflows/${DEPLOY_WORKFLOW_FILE}/runs?branch=${DEPLOY_BRANCH}&status=in_progress&per_page=10`);
    for (const run of Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : []) {
      if (run?.head_branch !== DEPLOY_BRANCH || !Number.isInteger(run?.id)) continue;
      for (let page = 1; page <= JOB_PAGES_MAX; page++) {
        const jobs = await get(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100&page=${page}`);
        const list = Array.isArray(jobs?.jobs) ? jobs.jobs : [];
        if (list.some((j) => j?.name === DEPLOY_JOB_NAME && j?.status === "in_progress")) return { inProgress: true, runId: run.id };
        if (list.length < 100) break;
      }
    }
    return { inProgress: false };
  } catch (e) {
    return { inProgress: false, unknown: String(e?.message || e).slice(0, 80) };
  }
}

/** The build the server at `target` reports (GET /health meta.build), or null when it names none. */
export async function readServedBuild({ target, fetchImpl = fetch } = {}) {
  if (!target) return null;
  try {
    const res = await fetchImpl(`${target}/health`, { signal: AbortSignal.timeout(DEPLOY_CHECK_TIMEOUT_MS) });
    const build = (await res.json())?.meta?.build;
    return typeof build === "string" && /^[0-9a-f]{7,40}$/i.test(build) ? build.toLowerCase() : null;
  } catch { return null; }
}

/**
 * The run's hold. `targetFetch` reads the target's build (the canary's own
 * marked fetch, so the read is booked as ours); `fetchImpl` reads GitHub and
 * must be a plain fetch, so the marker never leaves for another host. `check()` resolves to null when a paid leg may start, or to
 * the reason none may; after the first reason every later check returns it.
 */
export function createLegHold({ env = process.env, target = null, now = Date.now, fetchImpl = fetch, targetFetch = fetchImpl, log = console.log, warn = console.warn } = {}) {
  const repo = String(env?.CANARY_DEPLOY_WATCH_REPO || "").trim();
  let reason = null, kind = null, deployReadAt = -Infinity, warned = false, notStarted = 0, firstBuild = null;
  const hold = (k, why) => { kind = k; reason = why; log(`\nHELD  no new paid leg starts: ${why}`); return reason; };
  return {
    get reason() { return reason; },
    get kind() { return kind; },
    /** Legs not started because of the hold. */
    get notStarted() { return notStarted; },
    async check() {
      if (reason) { notStarted++; return reason; }
      const t = timeLimitHold(env, now());
      if (t) { notStarted++; return hold("time-limit", t); }
      if ((repo || target) && now() - deployReadAt >= DEPLOY_CHECK_TTL_MS) {
        const [build, d] = await Promise.all([readServedBuild({ target, fetchImpl: targetFetch }), repo ? readDeployInProgress({ repo, fetchImpl }) : { inProgress: false }]);
        deployReadAt = now();
        if (build && firstBuild && build !== firstBuild) { notStarted++; return hold("deploy", `production changed build mid-run (${firstBuild} to ${build}): a deploy is replacing the container`); }
        if (build && !firstBuild) firstBuild = build;
        if (d.inProgress) { notStarted++; return hold("deploy", `a production deploy is in progress (the ${DEPLOY_JOB_NAME} job of ${DEPLOY_WORKFLOW_FILE} run ${d.runId} on ${DEPLOY_BRANCH})`); }
        if (d.unknown && !warned) { warned = true; warn(`WARN  deploy watch could not read (${d.unknown}); legs run as if no deploy is in progress`); }
      }
      return null;
    },
  };
}
